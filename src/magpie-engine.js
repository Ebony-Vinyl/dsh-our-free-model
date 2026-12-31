import { spawn } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { existsSync, readFileSync, createReadStream, statSync } from 'node:fs'
import { mkdir, readFile, writeFile, rename, link, unlink, realpath, rm } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gunzip, inflate, brotliDecompress } from 'node:zlib'
import { restrictPermissions } from './open-external.js'
import { loopbackFetch } from './loopback-fetch.js'
import { hasEnginePayload, materializeEngine } from './engine-payload.js'
import { findLegacyEngine, readLegacyRuntime } from './magpie-legacy.js'
import {
  POLICY_REFUSED, assertEngineMutation, deniedLookup, filterEngineJSON, policyMutation, policyResponse,
} from './magpie-policy.js'

export const MAGPIE_UI_PREFIX = '/api/our-free-model/engine/ui/'
const PREFIX_HINT = '__ofm_ui_prefix'
const INTERNAL_KEY_ID = 'our-free-model-engine'
const INTERNAL_KEY_REASON = 'This gateway key is managed by the application and cannot be changed here.'
const MAX_ACTIVE = 128
const MAX_HTML = 4 * 1024 * 1024
const MAX_KEY_BODY = 64 * 1024
const START_TIMEOUT = 45_000
const STOP_TIMEOUT = 2500
const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])
const credentialHeaders = new Set([
  'authorization', 'cookie', 'cookie2', 'host', 'forwarded',
  'x-api-key', 'x-goog-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token',
])

function engineError(message, statusCode = 503) {
  return Object.assign(new Error(message), { statusCode })
}

// Both loopback transports ask for identity but receive raw bytes even when
// the engine compresses them. Bound the decoded size as well as the wire size.
const decoders = new Map([
  ['gzip', promisify(gunzip)], ['deflate', promisify(inflate)], ['br', promisify(brotliDecompress)],
])

async function filterPolicyBody(pathname, raw, encoding) {
  if (!raw.length) return raw
  try {
    for (const token of String(encoding || 'identity').toLowerCase().split(',').reverse()) {
      if (token.trim() === 'identity') continue
      const decode = decoders.get(token.trim())
      if (!decode) return undefined
      raw = await decode(raw, { maxOutputLength: MAX_HTML })
    }
    if (!raw.length) return raw
    const value = JSON.parse(new TextDecoder().decode(raw))
    return Buffer.from(JSON.stringify(filterEngineJSON(pathname, value)))
  } catch { return undefined }
}

const POLICY_JSON_FAILURE = 'Engine response is not valid JSON'
const policyFailureBody = () => Buffer.from(JSON.stringify({ error: POLICY_JSON_FAILURE }))

async function waitForExit(exited) {
  let timer
  try {
    return await Promise.race([exited.then(() => true), new Promise(resolve => { timer = setTimeout(resolve, STOP_TIMEOUT, false) })])
  } finally {
    clearTimeout(timer)
  }
}

function localPath(value) {
  if (typeof value !== 'string') throw engineError('Invalid engine path', 400)
  let decoded = value.split('?')[0]
  for (let i = 0; i < 4; i++) {
    let next
    try { next = decodeURIComponent(decoded) } catch { throw engineError('Invalid engine path', 400) }
    if (/[\u0000-\u0020\u007f\\#]/.test(next) || !next.startsWith('/') ||
      next.startsWith('//') || next.split('/').some(part => part === '.' || part === '..')) {
      throw engineError('Invalid engine path', 400)
    }
    if (next === decoded) break
    decoded = next
    if (i === 3) throw engineError('Invalid engine path', 400)
  }
  if (value.includes('#') || /[\r\n\0]/.test(value)) throw engineError('Invalid engine path', 400)
  const url = new URL(value, 'http://127.0.0.1')
  // Authentication belongs to the owner, never a browser-supplied query key.
  url.searchParams.delete('k')
  url.searchParams.delete(PREFIX_HINT)
  return url.pathname + url.search
}

function validatePrefix(value, mount = MAGPIE_UI_PREFIX) {
  if (typeof value !== 'string' || !value.endsWith(mount) ||
    !/^\/[A-Za-z0-9/._~%-]+$/.test(value) || localPath(value) !== value) {
    throw engineError('Invalid engine UI prefix', 400)
  }
  return value
}

function visiblePrefix(req, options) {
  const raw = String(req.url || '/')
  const pathname = raw.split('?')[0]
  const mount = options?.mount ?? MAGPIE_UI_PREFIX
  const marker = mount.slice(0, -1)
  const index = pathname.indexOf(marker)
  const derived = index >= 0 && ['', '/'].includes(pathname[index + marker.length] || '')
    ? pathname.slice(0, index) + mount : mount
  // A stripped outer mount cannot be inferred from headers. The browser bridge
  // carries its visible path as a validated path-only hint, removed upstream.
  const hint = new URL(raw, 'http://127.0.0.1').searchParams.get(PREFIX_HINT)
  return validatePrefix(options?.prefix ?? hint ?? derived, mount)
}

function routePath(destination) {
  return decodeURIComponent(destination.split('?')[0])
}

function callerKeysRoute(pathname) {
  return /^\/api\/caller-keys(?:\/[^/]+)?\/?$/.test(pathname)
}

function callerKeysMutation(method, pathname) {
  return method !== 'GET' && method !== 'HEAD' && callerKeysRoute(pathname)
}

function callerKeysListing(method, pathname) {
  return /^\/api\/caller-keys\/?$/.test(pathname) || callerKeysMutation(method, pathname)
}

function protectInternalKey(body) {
  let input
  try { input = JSON.parse(body.toString('utf8')) } catch { throw engineError('Invalid gateway key request', 400) }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw engineError('Invalid gateway key request', 400)
  // Go's JSON decoder accepts case-insensitive field names too.
  if (Object.entries(input).some(([name, value]) => name.toLowerCase() === 'key' && value === INTERNAL_KEY_ID)) {
    throw engineError(INTERNAL_KEY_REASON, 409)
  }
}

function publicKeyListing(body) {
  const value = JSON.parse(body.toString('utf8'))
  if (Array.isArray(value?.keys)) value.keys = value.keys.filter(row => row?.id !== INTERNAL_KEY_ID)
  return Buffer.from(JSON.stringify(value))
}

async function readBounded(body, limit, signal) {
  const reader = body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const chunks = []
    let size = 0
    while (true) {
      if (signal?.aborted) throw engineError('Engine request aborted')
      const next = await reader.read()
      if (next.done) break
      size += next.value.length
      if (size > limit) throw engineError('Engine response exceeds limit', 413)
      chunks.push(Buffer.from(next.value))
    }
    return Buffer.concat(chunks)
  } catch (error) { cancel(); throw error } finally { signal?.removeEventListener('abort', cancel) }
}

function readKeyBody(req, signal) {
  return readRequestBody(req, MAX_KEY_BODY, signal)
}

function readRequestBody(req, limit, signal) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const cleanup = () => {
      clearTimeout(timer)
      req.off('data', data)
      req.off('end', end)
      req.off('error', failed)
      req.off('aborted', failed)
      signal.removeEventListener('abort', aborted)
    }
    const rejectBody = error => { cleanup(); req.pause(); reject(error) }
    const data = chunk => {
      size += chunk.length
      if (size > limit) rejectBody(engineError('Engine request body exceeds limit', 413))
      else chunks.push(chunk)
    }
    const end = () => { cleanup(); resolve(Buffer.concat(chunks)) }
    const failed = () => rejectBody(engineError('Engine request interrupted', 400))
    const aborted = () => rejectBody(engineError('Engine request aborted'))
    const timer = setTimeout(() => rejectBody(engineError('Engine request timed out', 408)), 30_000)
    if (signal.aborted) { aborted(); return }
    signal.addEventListener('abort', aborted, { once: true })
    req.on('data', data)
    req.once('end', end)
    req.once('error', failed)
    req.once('aborted', failed)
  })
}

function safeHeaders(input) {
  const headers = Object.create(null)
  const entries = input instanceof Headers ? [...input] : Object.entries(input || {})
  const connection = entries.find(([name]) => name.toLowerCase() === 'connection')?.[1]
  const blocked = new Set(String(connection || '').toLowerCase().split(',').map(s => s.trim()))
  for (const [name, value] of entries) {
    const lower = name.toLowerCase()
    if (!hopHeaders.has(lower) && !credentialHeaders.has(lower) && !blocked.has(lower) &&
      !lower.startsWith('x-forwarded-') && !lower.startsWith('proxy-') &&
      !lower.startsWith('sec-websocket-')) headers[lower] = value
  }
  return headers
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve)
  })
  const port = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function bindLease(port = 0) {
  const server = net.createServer(socket => socket.destroy())
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve)
    })
    server.unref()
    return server
  } catch (error) { server.close(); throw error }
}

async function closeLease(server) {
  await new Promise(resolve => server.close(resolve))
}

// The durable file names an OS-held TCP lease, not a permanent exclusive file.
// Every contender binds the same port before changing it. The OS releases the
// lease on a parent crash; a reused PID never grants ownership of a live lease.
async function ownerLease(home) {
  const file = path.join(home, 'owner.lock')
  for (let attempt = 0; attempt < 3; attempt++) {
    const saved = await jsonFile(file, null)
    if (saved) {
      if (saved.version !== 1 || !Number.isInteger(saved.port) || saved.port < 1024 || saved.port > 65535) {
        throw engineError('Engine owner lock has an unsupported format')
      }
      let lease
      try { lease = await bindLease(saved.port) } catch (error) {
        if (error?.code === 'EACCES' || error?.code === 'EPERM') {
          // Windows reserves whole port ranges (winnat/Hyper-V/WSL) that drift
          // across reboots. A saved lease port inside one is unusable on this
          // boot, not owned: only a live listener reports EADDRINUSE. Drop the
          // stale record and take a fresh lease instead of failing startup (#688).
          await unlink(file).catch(() => {})
          continue
        }
        throw engineError('Magpie data directory already has an owner or its lease port is occupied')
      }
      try {
        await writeJSON(file, { version: 1, port: saved.port, pid: process.pid, token: randomBytes(16).toString('hex') })
        return lease
      } catch (error) { await closeLease(lease); throw error }
    }
    const lease = await bindLease()
    const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`
    try {
      await writeFile(temp, JSON.stringify({
        version: 1, port: lease.address().port, pid: process.pid, token: randomBytes(16).toString('hex'),
      }), { mode: 0o600, flag: 'wx' })
      restrictPermissions(temp)
      // Atomic publication never overwrites another owner's lease record.
      await link(temp, file)
      return lease
    } catch (error) {
      await closeLease(lease)
      if (error.code !== 'EEXIST') throw error
    } finally { await unlink(temp).catch(() => {}) }
  }
  throw engineError('Magpie data directory ownership changed during startup')
}

async function jsonFile(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw engineError('Engine settings could not be read')
  }
}

async function writeJSON(file, value) {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    restrictPermissions(temp)
    await rename(temp, file)
  } finally { await unlink(temp).catch(() => {}) }
}

// Executed before upstream scripts. Relative assets use <base>; dynamically
// assigned root URLs (including plugin frames and downloads) keep the prefix.
function browserBridge(prefix, mount = MAGPIE_UI_PREFIX) {
  return `(() => {
const configuredPrefix = ${JSON.stringify(prefix)};
const route = ${JSON.stringify(mount)};
const current = new URL(location.href);
const index = current.pathname.indexOf(route.slice(0, -1));
const prefix = index >= 0 && ["", "/"].includes(current.pathname[index + route.length - 1] || "")
  ? current.pathname.slice(0, index) + route : configuredPrefix;
const base = document.querySelector("base");
if (base) base.href = prefix;
const rewrite = value => {
  if (typeof value !== "string" && !(value instanceof URL)) return value;
  const text = String(value);
  if (/^(#|data:|blob:|mailto:|javascript:)/i.test(text)) return value;
  let url; try { url = new URL(text, location.href); } catch { return value; }
  if (url.origin !== location.origin) return value;
  if (!url.pathname.startsWith(prefix)) {
    const root = url.pathname.startsWith(configuredPrefix) ? configuredPrefix
      : url.pathname.startsWith(route) ? route : "/";
    url.pathname = prefix + url.pathname.slice(root.length);
  }
  if (prefix !== configuredPrefix) url.searchParams.set(${JSON.stringify(PREFIX_HINT)}, prefix);
  return url.pathname + url.search + url.hash;
};
const fetch = window.fetch;
window.fetch = function(input, init) {
  const method = String(init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (input instanceof Request) {
    const url = rewrite(input.url);
    if (url !== input.url) input = new Request(new URL(url, location.href), input);
  } else input = rewrite(input);
  return fetch.call(this, input, init).then(response => {
    if (response.ok && /^(POST|PUT|PATCH|DELETE)$/.test(method) && window.parent !== window) {
      window.parent.postMessage({type: "ofm:engine-changed"}, location.origin);
    }
    return response;
  });
};
for (const name of ["EventSource", "WebSocket"]) {
  const Original = window[name]; if (!Original) continue;
  window[name] = new Proxy(Original, {construct(Target, args) {
    args[0] = rewrite(args[0]); return Reflect.construct(Target, args);
  }});
}
const open = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function(method, url, ...args) { return open.call(this, method, rewrite(url), ...args); };
for (const [Type, prop] of [[HTMLIFrameElement,"src"],[HTMLImageElement,"src"],[HTMLScriptElement,"src"],
  [HTMLLinkElement,"href"],[HTMLAnchorElement,"href"],[HTMLFormElement,"action"],[HTMLSourceElement,"src"],
  [HTMLMediaElement,"src"],[HTMLVideoElement,"poster"],[HTMLObjectElement,"data"]]) {
  const descriptor = Object.getOwnPropertyDescriptor(Type.prototype, prop);
  if (descriptor?.set) Object.defineProperty(Type.prototype, prop, {...descriptor, set(value) { descriptor.set.call(this, rewrite(value)); }});
}
const setAttribute = Element.prototype.setAttribute;
Element.prototype.setAttribute = function(name, value) {
  return setAttribute.call(this, name, /^(src|href|action|poster|data)$/i.test(name) ? rewrite(value) : value);
};
const openWindow = window.open;
window.open = function(url, ...args) { return openWindow.call(this, rewrite(url), ...args); };
for (const name of ["pushState","replaceState"]) {
  const original = history[name];
  history[name] = function(state, title, url) { return original.call(this, state, title, url == null ? url : rewrite(url)); };
}
})();`
}

// Presentation only: the bundled assets, settings and sandbox pages stay intact.
// This is the engine's own page, styled to sit inside the host panel: the host
// supplies the theme tokens and its own toolbar, and a few rows upstream sizes
// for a wide window are given a narrow-panel answer. Nothing here renames,
// re-icons or hides anything the engine draws — the page stays magpie's.
const engineAppearanceCSS = `
:root[data-ofm-engine] :is(.top,.sidebar,.view,.row,.editor,.sheet,.dialog,.pop,.seg,button,input,textarea,select) { letter-spacing:0 }
:root[data-ofm-engine] :is(.row,.editor,.sheet,.dialog,.pop) { border-radius:8px }
:root[data-ofm-engine] :is(button,input,textarea,select) { font-family:var(--ui-font,var(--font)); }
/* Floating page tools measure this anchor, even with external controls. */
:root[data-ofm-external-controls] .top > .actions {
  position:absolute; right:0; top:0; display:flex!important;
  width:0; height:0; min-height:0!important; overflow:hidden;
  visibility:hidden; pointer-events:none;
}
:root[data-ofm-external-controls] #side #prefs { display:none!important }
:root[data-ofm-external-controls] body:not(.side-nav) > .top {
  display:block!important; height:auto!important; min-height:0!important;
  padding:0 0 8px!important; margin:0 12px 8px;
  border-bottom:1px solid var(--line-2);
}
:root[data-ofm-external-controls] body:not(.side-nav) #nav {
  position:relative!important; inset:auto!important; transform:none!important;
  display:flex!important; flex-wrap:wrap; flex-basis:auto!important; gap:2px;
  width:100%; max-width:100%; min-width:0; padding:0; overflow:visible!important;
}
:root[data-ofm-external-controls] body:not(.side-nav) #nav > .thumb { display:none }
:root[data-ofm-external-controls] body:not(.side-nav) #nav button {
  height:32px!important; padding:0 10px!important; font-size:12px!important;
}
:root[data-ofm-external-controls] body:not(.side-nav) #nav button.on { background:var(--pill); color:var(--fg); }
:root[data-ofm-engine] #view-providers .after-list.away { display:none!important }
:root[data-ofm-engine] #providerDiscovery {
  flex:none; gap:8px 12px; margin:0 0 12px; padding:10px 12px; border-radius:8px;
}
:root[data-ofm-engine] #providerDiscovery .who { flex:1 1 160px; gap:2px; }
:root[data-ofm-engine] #providerDiscovery .actions { min-height:0; gap:8px; }
:root[data-ofm-engine] #providerDiscovery button.text { height:32px; min-height:32px; }
:root[data-ofm-engine] #addSheet { padding-top:0; }
:root[data-ofm-engine] #addSheet > .row-head { height:auto; min-height:32px; gap:8px; }
:root[data-ofm-engine] #addSheet .find { height:32px; }
:root[data-ofm-engine] #addSheet .kind { padding-top:16px; }
/* Upstream's "Compact at" row (#876) shrinks and wraps inside the agent prefs,
   but the settings lists kept it flex:none: at a narrow panel width the fixed
   76px number input sticks past the clipped list and loses half its width.
   The same shrink-and-wrap answer, for the rows upstream missed. */
:root[data-ofm-engine] .row.pref .compact-at { flex:0 1 auto; min-width:0; flex-wrap:wrap; row-gap:6px; }
:root[data-ofm-engine-theme] {
  --ofm-bg:#f4f4f6; --ofm-card:#fff; --ofm-fg:#1c1c21; --ofm-quiet:#63636b;
  --ofm-muted:#85858d; --ofm-line:#e3e3e8; --ofm-accent:#4f46e5;
  --bg:var(--dsw-alias-bg-layer-1,var(--ofm-bg))!important;
  --card:var(--dsw-alias-bg-layer-3,var(--ofm-card))!important;
  --card-2:var(--dsw-alias-bg-layer-2,var(--ofm-bg))!important;
  --pill:var(--dsw-alias-bg-layer-2,var(--ofm-bg))!important;
  --pill-hover:color-mix(in srgb,var(--fg) 7%,var(--card))!important;
  --seg-track:var(--pill)!important; --seg-thumb:var(--card)!important;
  --line:var(--dsw-alias-border-l2,var(--ofm-line))!important;
  --line-2:var(--dsw-alias-border-l1,var(--ofm-line))!important;
  --fg:var(--dsw-alias-label-primary,var(--ofm-fg))!important;
  --fg-2:var(--dsw-alias-label-secondary,var(--ofm-quiet))!important;
  --ctl-fg:var(--fg-2)!important;
  --muted:var(--dsw-alias-label-tertiary,var(--ofm-muted))!important;
  --faint:var(--muted)!important;
  --accent:var(--dsw-alias-state-business-primary,var(--ofm-accent))!important;
  --accent-fg:var(--dsw-alias-label-on-accent,#fff)!important;
  --accent-soft:color-mix(in srgb,var(--accent) 12%,var(--card))!important;
  --sel:var(--accent-soft)!important;
  --green:var(--dsw-alias-state-success-primary,#189a58)!important;
  --red:var(--dsw-alias-state-error-primary,#d64545)!important;
  --amber:var(--dsw-alias-state-warning-primary,#b45309)!important;
  --green-soft:color-mix(in srgb,var(--green) 12%,var(--card))!important;
  --red-soft:color-mix(in srgb,var(--red) 12%,var(--card))!important;
  --amber-soft:color-mix(in srgb,var(--amber) 12%,var(--card))!important;
  --drift:var(--red)!important; --drift-soft:var(--red-soft)!important;
  --pop-bg:var(--card)!important;
  --font:var(--ofm-font,system-ui,sans-serif)!important;
  --ui-font:var(--ofm-font,system-ui,sans-serif)!important;
  color-scheme:var(--ofm-color-scheme)!important;
}
:root[data-ofm-engine-theme="dark"] {
  --ofm-bg:#18181b; --ofm-card:#27272a; --ofm-fg:#f4f4f5; --ofm-quiet:#d4d4d8;
  --ofm-muted:#a1a1aa; --ofm-line:#3f3f46; --ofm-accent:#a5b4fc;
}
`

function engineAppearanceBridge() {
  const root = document.documentElement
  root.setAttribute('data-ofm-engine', '')
  let variables = new Set()
  let scheme
  window.addEventListener('message', event => {
    if (window.parent === window || event.source !== window.parent || event.origin !== location.origin) return
    const data = event.data
    if (data?.type === 'ofm:engine-action') {
      if (!root.hasAttribute('data-ofm-external-controls')) return
      const id = data.action === 'refresh' ? 'sync' : data.action === 'settings' ? 'prefs' : null
      const button = id && document.getElementById(id)
      if (button && !button.disabled) button.click()
      return
    }
    if (!data || data.type !== 'ofm:engine-theme' ||
      !['light', 'dark'].includes(data.colorScheme) ||
      !data.variables || typeof data.variables !== 'object' || Array.isArray(data.variables) ||
      typeof data.fontFamily !== 'string' || data.fontFamily.length > 1024 ||
      !CSS.supports('font-family', data.fontFamily)) return
    const entries = Object.entries(data.variables)
    if (entries.length > 256 || entries.some(([name, value]) =>
      !/^--dsw-alias-[a-z0-9-]{1,96}$/.test(name) || typeof value !== 'string' ||
      value.length > 2048 || !CSS.supports('color', value))) return
    const next = new Set(entries.map(([name]) => name))
    for (const name of variables) if (!next.has(name)) root.style.removeProperty(name)
    for (const [name, value] of entries) root.style.setProperty(name, value)
    variables = next
    root.style.setProperty('--ofm-font', data.fontFamily)
    root.style.setProperty('--ofm-color-scheme', data.colorScheme)
    scheme = data.colorScheme
    root.setAttribute('data-ofm-engine-theme', scheme)
    root.setAttribute('data-theme', scheme)
    root.toggleAttribute('data-ofm-external-controls', data.externalControls === true)
  })
  // Upstream refreshes its saved appearance. The embedding host owns this
  // document's presentation, without writing back to those saved preferences.
  new MutationObserver(() => {
    if (scheme && root.getAttribute('data-theme') !== scheme) root.setAttribute('data-theme', scheme)
  }).observe(root, { attributes: true, attributeFilter: ['data-theme'] })
}

function rewriteHTML(html, pathname, prefix, mount = MAGPIE_UI_PREFIX) {
  const plugin = pathname.startsWith('/_magpie/plugin/')
  const relativeRoot = plugin ? '../'.repeat(pathname.split('/').filter(Boolean).length - 1) : ''
  html = html.replace(/\b(src|href|action|poster)=(["'])\/(?!\/)(.*?)\2/gi,
    (_, name, quote, rest) => `${name}=${quote}${relativeRoot}${rest}${quote}`)
  // Plugin pages keep their own relative directory and cannot execute injected
  // inline code (CSP). Their bridge is served unchanged from their token folder.
  if (plugin) return html
  const main = pathname === '/' || pathname === '/index.html'
  // The host's theme and its own toolbar; the page's own copy, icons and
  // branding are left exactly as upstream draws them.
  const appearance = main
    ? `<style id="ofm-engine-appearance">${engineAppearanceCSS}</style><script>(${engineAppearanceBridge.toString()})();</script>` : ''
  const injection = `<base href="${prefix}"><script>${browserBridge(prefix, mount)}</script>${appearance}`
  return /<head\b[^>]*>/i.test(html)
    ? html.replace(/<head\b[^>]*>/i, match => match + injection)
    : injection + html
}

function forbiddenFrame(headers, pathname) {
  return pathname.startsWith('/api/') && (headers.origin === 'null' ||
    ['iframe', 'frame', 'embed', 'object'].includes(headers['sec-fetch-dest']) ||
    (headers['sec-fetch-site'] === 'cross-site' && headers['sec-fetch-dest'] !== 'document'))
}

function protectUpdate(method, pathname) {
  if (method !== 'GET' && method !== 'HEAD' && /^\/api\/update(?:\/|$)/.test(pathname)) {
    throw engineError('Engine updates are managed by the application build', 409)
  }
}

// Inspect the serialized JSON that will be forwarded. Keep bodyless actions valid.
function parseBodyJSON(body) {
  if (body == null || body === '' || body.byteLength === 0) return {}
  try {
    if (typeof body === 'string') return JSON.parse(body.replace(/^\uFEFF/, ''))
    if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return JSON.parse(new TextDecoder().decode(body))
  } catch { /* Invalid JSON is refused by assertEngineMutation. */ }
  return null
}

/**
 * Owns one private Magpie child. request() returns a Fetch Response; gateway()
 * is privileged adapter-only access. The caller admits trusted UI requests and
 * enforces its own origin policy before proxy(). pauseForUpgrade() pauses
 * only the owned runtime, while close() disposes the whole engine and proxy.
 */
export function createMagpieEngine({ dataDir, logger, binary, pkgDir } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('dataDir must be an absolute path')
  const root = pkgDir ? path.resolve(pkgDir) : fileURLToPath(new URL('../', import.meta.url))
  const vendorDir = path.join(root, 'vendor', 'magpie')
  let metadata = {}
  try { metadata = JSON.parse(readFileSync(path.join(vendorDir, 'engine.json'), 'utf8')) } catch {}
  const target = `${process.platform}-${process.arch}`
  const entry = metadata.binaries?.[target]
  const entryPathOk = typeof entry?.path === 'string' && /^bin\/magpie-[a-z0-9-]+(?:\.exe)?$/.test(entry.path)
  const packaged = entryPathOk ? path.join(vendorDir, entry.path) : ''
  // A package from the current line carries no engine. Only a runtime the user
  // already materialized (or an explicit binary in a source checkout) is used.
  const legacy = binary || (packaged !== '' && existsSync(packaged)) ? null : findLegacyEngine(dataDir)
  const saved = legacy ?? readLegacyRuntime(dataDir)
  const retired = !binary && !(packaged !== '' && existsSync(packaged)) && !legacy
    && !hasEnginePayload(root, entry)
  let executable = binary ? path.resolve(binary)
    : legacy ? legacy.path
      : path.join(vendorDir, 'bin', `magpie-${target}${process.platform === 'win32' ? '.exe' : ''}`)
  const home = path.join(dataDir, 'magpie')
  let state = 'stopped'
  let error = null
  let child = null
  let exited = null
  let starting = null
  let closing = null
  let draining = null
  let upgradePause = null
  let lock = null
  let closed = false
  let webURL = ''
  let cookie = ''
  let gatewayURL = ''
  let gatewayKey = ''
  const lifetime = new AbortController()
  let runController = null
  let recovering = Promise.resolve()
  const active = new Map()
  const cancelOwnedRequests = () => {
    for (const [cancel, owned] of active) if (owned) cancel()
  }
  const status = () => ({
    state,
    available: !retired && (existsSync(executable) || (!binary && hasEnginePayload(root, entry))),
    retired, legacy: Boolean(legacy || (!entry && existsSync(executable))),
    version: metadata.version || saved?.version || null,
    revision: metadata.revision || saved?.revision || null, error,
  })
  const note = () => {
    // Only fixed messages: upstream stdout and stderr include credentials.
    try { logger?.info?.('Magpie engine started') } catch {}
  }
  const assertOpen = (owned = false) => {
    if (closed) throw engineError('Engine is closed')
    if (owned && upgradePause) throw engineError('Engine is paused for upgrade')
  }
  const stopChild = async () => {
    const owned = child
    if (!owned) return
    const exit = exited
    const alive = () => owned.exitCode === null && owned.signalCode === null
    if (alive()) owned.kill('SIGTERM')
    if (!await waitForExit(exit)) {
      if (alive()) owned.kill('SIGKILL')
      if (!await waitForExit(exit)) throw engineError('Magpie engine did not exit after SIGKILL')
    }
    child = exited = null
  }
  const stopRun = async () => {
    await stopChild()
    if (lock) {
      await closeLease(lock)
      lock = null
    }
    runController = null
    cookie = gatewayKey = gatewayURL = webURL = ''
  }
  const drain = () => {
    if (draining) return draining
    runController?.abort()
    draining = (async () => {
      await starting?.catch(() => {})
      await recovering
      await stopRun()
    })().finally(() => { draining = null })
    return draining
  }
  const boot = async () => {
    await recovering
    assertOpen(true)
    if (retired) throw engineError('The model workspace is no longer included in this build.', 410)
    // A timed-out stop retains the child and lease until its exit is confirmed.
    if (child || lock) await stopRun()
    assertOpen(true)
    if (!binary && !existsSync(executable) && entry?.compressed) {
      try {
        executable = await materializeEngine({ pkgDir: root, dataDir, entry })
      } catch (cause) {
        // The shard reassembly failed, and the reason is the only thing that
        // tells the user which of three very different repairs applies. #872
        // arrived as "模型工作台无法使用 / Magpie engine binary is unavailable",
        // a sentence that names no cause and no next step.
        throw engineError(`Magpie engine binary could not be restored from its shipped shards for ${target}: ${String(cause?.message ?? cause)}. Reinstall the plugin (the engine ships as src/engine-parts/*.part inside the package), or rebuild it with \`node scripts/build-magpie-engine.mjs\` in a source checkout.`)
      }
      assertOpen(true)
    }
    if (!existsSync(executable)) {
      const why = binary
        ? `the configured engine path ${executable} does not exist`
        : entry?.compressed
          ? `neither ${executable} nor the shipped shards under src/engine-parts/ are present`
          : `no engine build is pinned for ${target}`
      throw engineError(`Magpie engine binary is unavailable — ${why}. The model workspace needs this binary; reinstall the plugin, or run \`node scripts/build-magpie-engine.mjs\` in a source checkout. Other lanes are unaffected.`)
    }
    const beside = path.dirname(await realpath(executable))
    if (existsSync(path.join(beside, '.portable')) || existsSync(path.join(beside, 'data'))) {
      throw engineError('Engine portable data would override private configuration')
    }
    if (!binary) {
      const expected = entry?.sha256 ?? legacy?.sha256 ?? ''
      if (!expected) throw engineError('Magpie legacy engine has no recorded digest')
      const digest = createHash('sha256')
      for await (const chunk of createReadStream(executable)) digest.update(chunk)
      if (digest.digest('hex') !== expected) throw engineError('Magpie engine binary checksum mismatch')
    }
    await mkdir(home, { recursive: true, mode: 0o700 })
    assertOpen(true)
    lock = await ownerLease(home)
    const controller = new AbortController()
    runController = controller
    try {
      assertOpen(true)
      const dirs = Object.fromEntries(['config', 'cache', 'data', 'state'].map(name => [name, path.join(home, name)]))
      for (const dir of [...Object.values(dirs), path.join(dirs.config, 'magpie')]) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
      }
      const config = path.join(dirs.config, 'magpie')
      const prefs = await jsonFile(path.join(config, 'settings.json'), { noAccountDiscovery: true, noStats: true, noUsageStats: true })
      if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) throw engineError('Invalid engine settings')
      let gatewayPort = prefs.port
      if (gatewayPort !== undefined && (!Number.isInteger(gatewayPort) || gatewayPort < 1024 || gatewayPort > 65535)) {
        throw engineError('Saved engine gateway port is invalid')
      }
      if (gatewayPort !== undefined) {
        try {
          const reservation = await bindLease(gatewayPort)
          await closeLease(reservation)
        } catch {
          // The saved port is a preference, not a requirement: another listener
          // or a Windows reserved range that drifted across reboots (#688) must
          // not block startup. Take a fresh port; it is persisted right below.
          gatewayPort = await freePort()
        }
      } else gatewayPort = await freePort()
      let webPort = await freePort()
      while (webPort === gatewayPort) webPort = await freePort()
      const keys = await jsonFile(path.join(config, 'caller-keys.json'), [])
      if (!Array.isArray(keys)) throw engineError('Invalid engine key store')
      const ownedID = INTERNAL_KEY_ID
      const savedKey = keys.find(key => key?.id === ownedID)?.secret
      gatewayKey = typeof savedKey === 'string' && /^sk-magpie-key-[a-f0-9]{64}$/.test(savedKey)
        ? savedKey : `sk-magpie-key-${randomBytes(32).toString('hex')}`
      await writeJSON(path.join(config, 'caller-keys.json'), [
        ...keys.filter(key => key?.id !== ownedID),
        { id: ownedID, name: 'Our Free Model engine', secret: gatewayKey },
      ])
      await writeJSON(path.join(config, 'settings.json'), {
        ...prefs, port: gatewayPort, lan: false,
        noAutoUpdate: true, noAutoDownload: true, autoRestart: false,
      })
      const webKey = randomBytes(32).toString('hex')
      webURL = `http://127.0.0.1:${webPort}`
      gatewayURL = `http://127.0.0.1:${gatewayPort}`
      cookie = `magpie_web_${webPort}=${webKey}`
      const env = { ...process.env }
      // An inherited Magpie override must never redirect this owned instance.
      for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('MAGPIE_')) delete env[key]
      // The engine wires every agent it finds under the user's home (ZCode's
      // provider_config.json, Codex's config.toml, …) to itself when it starts.
      // This engine's catalog is its own and may be empty, so that startup sync
      // would rewrite those agents with no models. Give it a home of its own:
      // it still serves its page, and no file of a real agent is touched. The
      // Windows folders os.UserConfigDir reads are moved too, for the agents
      // that keep their settings there (VS Code, Cline, …).
      const agentHome = path.join(home, 'agent-home')
      const agentRoaming = path.join(agentHome, 'AppData', 'Roaming')
      const agentLocal = path.join(agentHome, 'AppData', 'Local')
      for (const dir of [agentHome, agentRoaming, agentLocal]) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
      }
      // The engine goes straight to -p for a while after Claude Code's
      // interactive mode failed to start (its claude-tui-broken mark, under
      // this engine's LOCALAPPDATA). A mark earned by the previous engine
      // says nothing about this one: after an engine upgrade that carries a
      // start fix, a stale mark would keep the TUI off for up to a day.
      // Forget it when the engine's revision changes.
      const engineRevision = metadata.revision || ''
      if (engineRevision !== '') {
        const revisionFile = path.join(home, '.ofm-engine-revision')
        let previousRevision = ''
        try { previousRevision = (await readFile(revisionFile, 'utf8')).trim() } catch { /* first boot: no mark to forget either */ }
        if (previousRevision !== engineRevision) {
          await rm(path.join(agentLocal, 'magpie', 'claude-tui-broken'), { force: true }).catch(() => {})
          await writeFile(revisionFile, `${engineRevision}\n`).catch(() => {})
        }
      }
      // Windows folds every ancestor of a session folder into a 260-character
      // budget; this redirection adds ~40, and claude appends a slug of the
      // whole project path on top. A long or non-ASCII data home is the class
      // of failure behind "rename the folder to something short and it works"
      // — say so up front, with the escape hatch, instead of leaving a bare
      // mkdir error nobody can act on.
      if (agentHome.length > 200 || /[^\x20-\x7E]/.test(agentHome)) {
        logger?.warn?.(`our-free-model: 引擎数据目录较长或含非 ASCII 字符（${agentHome.length} 字符）——Claude 等客户端可能无法新建会话文件夹；如遇到，请把 DSH_HOME 指向一个短的纯英文路径后重启。(engine data home is long or contains non-ASCII characters; if agents cannot create session folders, point DSH_HOME at a short ASCII path and restart)`)
      }
      Object.assign(env, {
        HOME: agentHome, USERPROFILE: agentHome,
        APPDATA: agentRoaming, LOCALAPPDATA: agentLocal,
        XDG_CONFIG_HOME: dirs.config, XDG_CACHE_HOME: dirs.cache,
        XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state,
        MAGPIE_ADDR: `127.0.0.1:${gatewayPort}`, MAGPIE_WEB_KEY: webKey,
        MAGPIE_NO_SHORTCUT: '1',
      })
      assertOpen(true)
      child = spawn(executable, ['web', '--addr', `127.0.0.1:${webPort}`, '--no-open'], {
        cwd: home, env, stdio: 'ignore', shell: false, windowsHide: true,
      })
      const owned = child
      let spawnFailed = false
      exited = new Promise(resolve => {
        owned.on('error', () => {
          // A signal delivery error must not be mistaken for an exited child.
          if (owned.pid === undefined) { spawnFailed = true; resolve() }
        })
        owned.once('exit', resolve)
      })
      exited.then(() => {
        if (child !== owned) return
        controller.abort()
        if (!closed && state === 'ready') {
          state = 'error'
          error = 'Magpie engine exited'
          cancelOwnedRequests()
          // start() waits for this run's cleanup before acquiring a new lease.
          recovering = stopRun().catch(() => { error = 'Magpie engine cleanup failed' })
        }
      })
      const deadline = Date.now() + START_TIMEOUT
      while (Date.now() < deadline) {
        assertOpen(true)
        if (spawnFailed || child.exitCode !== null || child.signalCode !== null) throw engineError('Magpie engine failed to start')
        try {
          // /api is not a route upstream; use its authenticated JSON /api/settings
          // rather than mistaking the static file server's 404 for readiness.
          const response = await loopbackFetch(`${webURL}/api/settings`, {
            headers: { cookie, accept: 'application/json' }, redirect: 'error',
            signal: AbortSignal.any([lifetime.signal, controller.signal, AbortSignal.timeout(1500)]),
          })
          const body = await response.json()
          if (response.ok && body && typeof body === 'object' && !Array.isArray(body)) {
            assertOpen(true)
            if (controller.signal.aborted || spawnFailed || owned.exitCode !== null || owned.signalCode !== null) {
              throw engineError('Magpie engine failed to start')
            }
            state = 'ready'
            note()
            return status()
          }
        } catch {}
        await delay(100, undefined, { signal: controller.signal })
      }
      throw engineError('Magpie engine readiness timed out')
    } catch (failure) {
      controller.abort()
      await stopRun()
      throw failure
    }
  }
  const start = () => {
    try { assertOpen(true) } catch (failure) { return Promise.reject(failure) }
    if (state === 'ready') return Promise.resolve(status())
    if (starting) return starting
    state = 'starting'
    error = null
    starting = boot().catch(failure => {
      assertOpen(true)
      state = 'error'
      error = failure.statusCode ? failure.message : 'Magpie engine could not start'
      throw failure.statusCode ? failure : engineError(error)
    }).finally(() => { starting = null })
    return starting
  }
  const request = async (method, subpath, options = {}) => {
    const destination = localPath(subpath)
    const pathname = routePath(destination)
    const verb = String(method).toUpperCase()
    protectUpdate(verb, pathname)
    if (deniedLookup(pathname, new URL(destination, 'http://127.0.0.1').searchParams)) {
      throw engineError(POLICY_REFUSED, 403)
    }
    if (forbiddenFrame(options.headers || {}, pathname)) throw engineError('Framed engine API access is forbidden', 403)
    await start()
    assertOpen(true)
    if (active.size >= MAX_ACTIVE) throw engineError('Engine request limit reached', 503)
    const controller = new AbortController()
    const signal = AbortSignal.any([
      lifetime.signal, ...(runController ? [runController.signal] : []), controller.signal,
      ...(options.signal ? [options.signal] : []), AbortSignal.timeout(30_000),
    ])
    const finish = () => { active.delete(cancel); signal.removeEventListener('abort', finish) }
    const cancel = () => { controller.abort(); finish() }
    active.set(cancel, true)
    signal.addEventListener('abort', finish, { once: true })
    try {
      const headers = safeHeaders(options.headers)
      headers.cookie = cookie
      headers.origin = webURL
      headers.referer = `${webURL}/`
      let body = options.body
      if (body != null && typeof body === 'object' && !ArrayBuffer.isView(body) &&
        !(body instanceof ArrayBuffer) && !(body instanceof Blob) && !(body instanceof FormData) &&
        !(body instanceof URLSearchParams) && typeof body.pipe !== 'function' && typeof body.getReader !== 'function') {
        body = JSON.stringify(body)
        headers['content-type'] ??= 'application/json'
      }
      if (policyMutation(verb, pathname)) assertEngineMutation(verb, pathname, parseBodyJSON(body))
      if (callerKeysMutation(verb, pathname)) {
        const stream = new Response(body).body
        body = stream ? await readBounded(stream, MAX_KEY_BODY, signal) : Buffer.alloc(0)
        protectInternalKey(body)
        headers['content-length'] = String(body.length)
      }
      const response = await loopbackFetch(webURL + destination, {
        method: verb, headers, body, redirect: 'manual',
        ...(body && (typeof body.pipe === 'function' || typeof body.getReader === 'function') ? { duplex: 'half' } : {}),
        signal,
      })
      if (!response.body) { finish(); return response }
      if (response.ok && callerKeysListing(verb, pathname) && /json/i.test(response.headers.get('content-type') || '')) {
        const body = publicKeyListing(await readBounded(response.body, MAX_HTML, signal))
        const headers = new Headers(response.headers)
        for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key)
        finish()
        return new Response(body, { status: response.status, statusText: response.statusText, headers })
      }
      if (response.ok && policyResponse(pathname) && /json/i.test(response.headers.get('content-type') || '')) {
        const raw = await readBounded(response.body, MAX_HTML, signal)
        const filtered = await filterPolicyBody(pathname, raw, response.headers.get('content-encoding'))
        if (filtered === undefined) {
          finish()
          return new Response(policyFailureBody(), {
            status: 502, statusText: 'Bad Gateway',
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          })
        }
        const headers = new Headers(response.headers)
        for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key)
        finish()
        return new Response(filtered, { status: response.status, statusText: response.statusText, headers })
      }
      const reader = response.body.getReader()
      const bodyStream = new ReadableStream({
        async pull(stream) {
          try {
            const next = await reader.read()
            if (next.done) { stream.close(); finish() } else stream.enqueue(next.value)
          } catch (error) {
            // An abort is a cancellation, not an engine failure. `loopbackFetch`
            // already errors its reader with `signal.reason` (an AbortError for
            // a caller abort, the owner's own error for a shutdown); reuse that
            // reason so callers can tell the two apart and retry only faults.
            stream.error(signal.aborted ? signal.reason ?? error : engineError('Engine response interrupted'))
            finish()
          }
        },
        async cancel() { cancel(); await reader.cancel().catch(() => {}); finish() },
      })
      return new Response(bodyStream, { status: response.status, statusText: response.statusText, headers: response.headers })
    } catch (failure) {
      finish()
      if (failure.statusCode === 409 && failure.message === INTERNAL_KEY_REASON) throw failure
      if (failure.statusCode === 403 && failure.message === POLICY_REFUSED) throw failure
      if (failure.statusCode === 400) throw engineError('Invalid gateway key request', 400)
      if (failure.statusCode === 413) throw engineError('Gateway key request exceeds limit', 413)
      if (options.signal?.aborted) throw new DOMException('Engine request aborted', 'AbortError')
      // The engine's own transport refusals carry the actionable fact (the
      // refused path, the socket error); a bare "Engine request failed" turns a
      // diagnosable boot into a support thread. Keep the detail, bounded, and
      // never from response bodies — those can quote user content.
      const detail = typeof failure?.message === 'string' && failure.message !== ''
        ? `: ${failure.message.slice(0, 160)}` : ''
      throw engineError(`Engine request failed${detail}`)
    }
  }
  const proxy = async (req, res, subpath = '/', options = {}) => {
    const owned = !options.connection
    let destination
    let pathname
    let prefix
    let forwardedBody
    let proxyOrigin, privateHeaders
    // The mount outlives the try block: the response handler rewrites HTML for
    // it long after the preflight checks have finished.
    const mount = options.mount ?? MAGPIE_UI_PREFIX
    try {
      if (typeof subpath !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(subpath)) throw engineError('Invalid engine path', 400)
      destination = localPath(subpath.startsWith('/') ? subpath : `/${subpath}`)
      pathname = routePath(destination)
      prefix = visiblePrefix(req, options)
      protectUpdate(req.method, pathname)
      if (deniedLookup(pathname, new URL(destination, 'http://127.0.0.1').searchParams)) {
        throw engineError(POLICY_REFUSED, 403)
      }
      if (forbiddenFrame(req.headers, pathname)) throw engineError('Framed engine API access is forbidden', 403)
      if (options.connection) {
        const connection = options.connection, target = new URL(connection.origin)
        if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port || target.username || target.password || target.pathname !== '/' || target.search || target.hash || typeof connection.headersFor !== 'function') throw engineError('Invalid workbench connection', 503)
        proxyOrigin = target.origin
      } else {
        await start()
        proxyOrigin = webURL
        privateHeaders = { cookie }
      }
      assertOpen(owned)
      if (req.aborted || res.destroyed) return
      if (active.size >= MAX_ACTIVE) throw engineError('Engine request limit reached')
      const settingsWrite = options.connection && req.method === 'POST' && /^\/api\/settings\/?$/i.test(pathname)
      if (callerKeysMutation(req.method, pathname) || policyMutation(req.method, pathname) || settingsWrite) {
        const controller = new AbortController()
        const cancel = () => controller.abort()
        active.set(cancel, owned)
        try {
          forwardedBody = await readRequestBody(req, MAX_KEY_BODY, AbortSignal.any([
            lifetime.signal, ...(owned && runController ? [runController.signal] : []), ...(options.signal ? [options.signal] : []), controller.signal,
          ]))
          if (callerKeysMutation(req.method, pathname)) protectInternalKey(forwardedBody)
          else assertEngineMutation(req.method, pathname, parseBodyJSON(forwardedBody))
        } finally { active.delete(cancel) }
        assertOpen(owned)
      }
      if (options.connection) privateHeaders = options.connection.headersFor({ method: req.method, path: destination, body: forwardedBody })
    } catch (failure) {
      if (!res.headersSent && !res.destroyed) {
        const requestDenied = failure.code === 'MAGPIE_LAUNCHER_REQUEST_DENIED'
        res.writeHead(requestDenied ? 409 : failure.statusCode || 503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
        res.end(requestDenied ? 'MAGPIE_LAUNCHER_REQUEST_DENIED' : failure.statusCode ? failure.message : 'Engine proxy failed', () => {
          if (failure.statusCode === 413 || failure.statusCode === 408) req.destroy()
        })
      }
      return
    }
    return new Promise(resolve => {
      const headers = safeHeaders(req.headers)
      Object.assign(headers, privateHeaders)
      headers.origin = proxyOrigin
      headers.referer = `${proxyOrigin}/`
      headers['accept-encoding'] = 'identity'
      if (forwardedBody) headers['content-length'] = String(forwardedBody.length)
      if (pathname === '/' || pathname === '/index.html') {
        delete headers['if-none-match']
        delete headers['if-modified-since']
        delete headers.range
      }
      const upstream = http.request(proxyOrigin + destination, { method: req.method, headers, agent: false })
      let incoming
      let done = false
      const finish = () => {
        if (done) return
        done = true
        active.delete(cancel)
        req.off('aborted', cancel)
        req.off('error', cancel)
        res.off('close', cancel)
        resolve()
      }
      const cancel = () => { upstream.destroy(); incoming?.destroy(); if (!res.destroyed) res.destroy(); finish() }
      active.set(cancel, owned)
      req.once('aborted', cancel)
      req.once('error', cancel)
      res.once('close', cancel)
      upstream.setTimeout(30_000, () => upstream.destroy(engineError('Engine proxy timed out')))
      upstream.once('error', () => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('Engine proxy failed')
        } else if (!res.destroyed) res.destroy()
        finish()
      })
      upstream.once('response', async response => {
        incoming = response
        upstream.setTimeout(0)
        response.once('error', cancel)
        response.once('aborted', cancel)
        const outgoing = Object.create(null)
        const nominated = String(response.headers.connection || '').toLowerCase().split(',').map(s => s.trim())
        for (const [name, value] of Object.entries(response.headers)) {
          if (!hopHeaders.has(name) && !nominated.includes(name) &&
            !['set-cookie', 'set-cookie2', 'www-authenticate', 'access-control-allow-origin', 'access-control-allow-credentials'].includes(name)) {
            outgoing[name] = value
          }
        }
        try {
          if (outgoing.location) {
            const url = new URL(outgoing.location, proxyOrigin + destination)
            if (url.origin === proxyOrigin || String(outgoing.location).startsWith('/')) {
              const rewritten = localPath(url.pathname + url.search)
              outgoing.location = prefix + rewritten.slice(1) + url.hash
            }
          }
          if (pathname.startsWith('/_magpie/plugin/') && outgoing['content-security-policy']) {
            const host = String(req.headers.host || '')
            if (!/^[a-zA-Z0-9.[\]:-]+$/.test(host)) throw engineError('Invalid proxy host', 400)
            const source = new URL(proxyOrigin).host + '/_magpie/plugin/'
            outgoing['content-security-policy'] = outgoing['content-security-policy'].replaceAll(source, host + prefix + '_magpie/plugin/')
          }
          const html = /\btext\/html\b/i.test(outgoing['content-type'] || '') &&
            !/\battachment\b/i.test(outgoing['content-disposition'] || '') && req.method !== 'HEAD'
          const keys = callerKeysListing(req.method, pathname) && /json/i.test(outgoing['content-type'] || '') && req.method !== 'HEAD'
          const policy = !keys && req.method !== 'HEAD' && response.statusCode === 200 &&
            policyResponse(pathname) && /\bjson\b/i.test(outgoing['content-type'] || '')
          if ((html || keys || policy) && response.statusCode === 200) {
            const chunks = []
            let size = 0
            for await (const chunk of response) {
              size += chunk.length
              if (size > MAX_HTML) throw engineError('Engine response exceeds limit', 502)
              chunks.push(chunk)
            }
            const raw = Buffer.concat(chunks)
            let body
            if (keys) body = publicKeyListing(raw)
            else if (policy) {
              body = await filterPolicyBody(pathname, raw, outgoing['content-encoding'])
              if (body === undefined) {
                const failure = policyFailureBody()
                for (const key of Object.keys(outgoing)) delete outgoing[key]
                outgoing['content-type'] = 'application/json; charset=utf-8'
                outgoing['cache-control'] = 'no-store'
                outgoing['content-length'] = String(failure.length)
                res.writeHead(502, outgoing)
                res.end(failure, finish)
                return
              }
            } else body = Buffer.from(rewriteHTML(raw.toString('utf8'), pathname, prefix, mount))
            for (const key of ['content-length', 'content-encoding', 'etag', 'last-modified', 'accept-ranges', 'content-range']) delete outgoing[key]
            outgoing['content-length'] = body.length
            outgoing['cache-control'] = 'no-store'
            res.writeHead(response.statusCode, outgoing)
            res.end(body, finish)
          } else {
            res.writeHead(response.statusCode, outgoing)
            response.pipe(res)
            res.once('finish', finish)
          }
        } catch {
          response.destroy()
          if (!res.headersSent && !res.destroyed) { res.writeHead(502); res.end('Engine proxy failed') }
          else if (!res.destroyed) res.destroy()
          finish()
        }
      })
      if (forwardedBody) upstream.end(forwardedBody)
      else req.pipe(upstream)
    })
  }
  const pauseForUpgrade = async () => {
    assertOpen(true)
    const wasRunning = state === 'ready' || starting !== null
    const resume = async ({ restart = true } = {}) => {
      if (upgradePause !== resume) return
      upgradePause = null
      if (wasRunning && restart && !closed) return start()
    }
    upgradePause = resume
    if (wasRunning || child || lock) state = 'stopping'
    cancelOwnedRequests()
    try {
      await drain()
      assertOpen()
      if (state === 'stopping') {
        state = 'stopped'
        error = null
      }
      return resume
    } catch (failure) {
      upgradePause = null
      if (!closed) {
        state = 'error'
        error = failure.statusCode ? failure.message : 'Magpie engine could not stop'
      }
      throw failure
    }
  }
  const close = () => {
    if (closing) return closing
    closed = true
    state = 'closing'
    lifetime.abort()
    for (const cancel of active.keys()) cancel()
    closing = drain().then(() => {
      state = 'closed'
      return status()
    })
    closing.catch(() => { closing = null })
    return closing
  }
  const gateway = () => {
    if (state !== 'ready' || closed) throw engineError('Magpie engine is not running')
    return { url: gatewayURL, key: gatewayKey }
  }
  return { start, status, pauseForUpgrade, close, request, proxy, gateway }
}

/**
 * A lightweight PATH probe for the agent CLIs the engine connects to (claude
 * first among them). The engine manages agent installs itself, but its
 * downloader cannot reach the release host from every network, so the practical
 * requirement is a pre-installed CLI — warn at boot instead of at the user's
 * first failed connect. Never resolves shell shims deeper than a PATH entry.
 */
export function findAgentCli(command) {
  const name = String(command ?? '').trim()
  if (name === '' || name.includes('/') || name.includes('\\')) return undefined
  const spellings = process.platform === 'win32' ? ['.cmd', '.bat', '.exe', ''] : ['']
  const dirs = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
    ...(process.platform === 'win32' && process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm')] : []),
  ]
  for (const dir of dirs) {
    for (const spelling of spellings) {
      const candidate = path.join(dir, `${name}${spelling}`)
      try { if (statSync(candidate).isFile()) return candidate } catch { /* try the next spelling */ }
    }
  }
  return undefined
}
