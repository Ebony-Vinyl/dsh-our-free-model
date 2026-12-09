import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto'
import { inspectPackage, contentHash } from './loader.mjs'
import { bounded, canonical, currentContribution, jsonResult, permit, requireThat, scopeView, timeLimit, validateJson } from '../agent-runtime/core/guards.mjs'

export const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-scripts"
const headers = () => ({ 'Content-Security-Policy': PAGE_CSP, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
const digest = value => createHash('sha256').update(value).digest()
const mime = file => ({ '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2' }[path.extname(file).toLowerCase()] ?? 'application/octet-stream')
function resolvePackageRoot(root) {
  requireThat(typeof root === 'string' && path.isAbsolute(root), 'PAGE_RESOURCE_DENIED')
  const stat = fs.lstatSync(root)
  requireThat(stat.isDirectory() && !stat.isSymbolicLink(), 'PAGE_RESOURCE_DENIED')
  return fs.realpathSync(root)
}
function checkedPackage(installed) {
  const realRoot = resolvePackageRoot(installed.root)
  for (const file of Object.keys(installed.files)) {
    let cursor = realRoot
    for (const part of file.split('/')) { cursor = path.join(cursor, part); requireThat(!fs.lstatSync(cursor).isSymbolicLink(), 'PAGE_RESOURCE_DENIED') }
  }
  return inspectPackage(installed)
}

/** Tokens stay in the trusted bridge; never put them in a URL or page asset. */
export class PageHost {
  #views = new Map()
  constructor({ runtime, clock = () => Date.now(), maxViews = 128 } = {}) {
    requireThat(runtime?.invoke && runtime?.registry && Number.isSafeInteger(maxViews) && maxViews > 0 && maxViews <= 4096, 'INVALID_PAGE_HOST')
    Object.assign(this, { runtime, clock, maxViews })
  }
  list(scope) {
    scopeView(scope)
    return this.runtime.registry.list().filter(row => ['pages', 'panels', 'menus'].includes(row.kind)).filter(row => {
      try { permit(scope, row.packageId, [row.kind]); currentContribution(this.runtime, row.packageId, row.kind, row.id); return true } catch { return false }
    }).map(row => ({ ...row, name: `${row.packageId}/${row.id}` }))
  }
  openMenu({ packageId, id, scope, ...options }) {
    const { row } = currentContribution(this.runtime, packageId, 'menus', id)
    permit(scope, packageId, ['menus'])
    return this.open({ ...options, packageId, kind: 'pages', id: row.descriptor.targetPage, scope })
  }
  open({ packageId, kind = 'pages', id, scope, ttlMs = 60000, assetPaths = [] } = {}) {
    requireThat(['pages', 'panels'].includes(kind), 'INVALID_PAGE_KIND'); timeLimit(ttlMs)
    const accountRef = permit(scope, packageId, [kind]), { installed, row } = currentContribution(this.runtime, packageId, kind, id)
    checkedPackage(installed)
    for (const [key, expected] of [['connectSrc', "'none'"], ['scriptSrc', "'self'"]]) if (row.descriptor.csp?.[key]) requireThat(row.descriptor.csp[key].every(value => value === expected), 'UNSAFE_PAGE_CSP')
    requireThat(Array.isArray(assetPaths) && assetPaths.every(file => typeof file === 'string' && Object.hasOwn(installed.files, file)), 'UNDECLARED_PAGE_ASSET')
    const parent = path.posix.dirname(row.descriptor.entry)
    const allowed = Object.keys(installed.files).filter(file => file === row.descriptor.entry || parent !== '.' && file.startsWith(`${parent}/`) || assetPaths.includes(file))
    requireThat(allowed.includes(row.descriptor.entry), 'UNDECLARED_PAGE_ASSET')
    for (const [key, value] of this.#views) if (value.expiresAt <= this.clock()) this.#views.delete(key)
    requireThat(this.#views.size < this.maxViews, 'PAGE_VIEW_LIMIT')
    const viewId = randomUUID(), token = randomBytes(32).toString('base64url'), expiresAt = this.clock() + ttlMs
    this.#views.set(viewId, { tokenHash: digest(token), packageId, kind, id, expiresAt, scope: canonical(scopeView(scope)), accountRef, version: installed.manifest.version, runtimeContentSha256: installed.runtimeContentSha256, manifest: canonical(installed.manifest), allowed, generation: installed.generation })
    return { viewId, token, expiresAt, packageId, kind, id, entry: row.descriptor.entry, headers: headers() }
  }
  #validate({ viewId, token, scope }) {
    const view = this.#views.get(viewId)
    requireThat(view && typeof token === 'string' && token.length <= 128 && timingSafeEqual(view.tokenHash, digest(token)), 'PAGE_CAPABILITY_INVALID')
    requireThat(this.clock() < view.expiresAt, 'PAGE_CAPABILITY_EXPIRED')
    requireThat(view.scope === canonical(scopeView(scope)), 'PAGE_SCOPE_MISMATCH')
    permit(scope, view.packageId, [view.kind])
    const { installed, row } = currentContribution(this.runtime, view.packageId, view.kind, view.id)
    requireThat(view.version === installed.manifest.version && view.runtimeContentSha256 === installed.runtimeContentSha256 && view.manifest === canonical(installed.manifest) && view.generation === installed.generation, 'PAGE_CAPABILITY_STALE')
    checkedPackage(installed)
    return { view, installed, row }
  }
  readResource({ viewId, token, scope, resourcePath } = {}) {
    const { view, installed } = this.#validate({ viewId, token, scope })
    requireThat(typeof resourcePath === 'string' && view.allowed.includes(resourcePath), 'PAGE_RESOURCE_DENIED')
    const realRoot = resolvePackageRoot(installed.root)
    let cursor = realRoot
    for (const part of resourcePath.split('/')) { cursor = path.join(cursor, part); requireThat(!fs.lstatSync(cursor).isSymbolicLink(), 'PAGE_RESOURCE_DENIED') }
    const real = fs.realpathSync(cursor), relative = path.relative(realRoot, real)
    requireThat(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) && fs.lstatSync(real).isFile(), 'PAGE_RESOURCE_DENIED')
    const bytes = fs.readFileSync(real)
    requireThat(contentHash(bytes) === installed.files[resourcePath], 'PAGE_RESOURCE_CHANGED')
    return { bytes, mimeType: mime(resourcePath), headers: headers() }
  }
  async rpc({ viewId, token, scope, method, input, signal, timeoutMs = 5000, hostContext } = {}) {
    const { view, row } = this.#validate({ viewId, token, scope })
    requireThat(row.descriptor.rpcMethods.includes(method), 'PAGE_RPC_DENIED')
    permit(scope, view.packageId, [view.kind, `rpc:${method}`]); validateJson(input)
    const result = await bounded(activeSignal => this.runtime.invoke({ packageId: view.packageId, kind: view.kind, id: view.id, method, input, accountRef: view.accountRef, signal: activeSignal, timeoutMs, hostContext }), { signal, timeoutMs })
    // Returned URLs remain data. PageHost never fetches them or issues resources.
    await jsonResult(result)
    this.#validate({ viewId, token, scope })
    return result
  }
  revoke(viewId) { return this.#views.delete(viewId) }
  closeView(input) { this.#validate(input); return { closed: this.#views.delete(input.viewId) } }
  revokePackage(packageId) { for (const [id, view] of this.#views) if (view.packageId === packageId) this.#views.delete(id) }
  close() { this.#views.clear() }
}
