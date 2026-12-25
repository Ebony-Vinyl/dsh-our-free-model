import http from 'node:http'
import https from 'node:https'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import { urlToHttpOptions } from 'node:url'

const preloadOption = `--import "${new URL('./offline-preload.mjs', import.meta.url).href}"`
const blocked = () => Object.assign(new Error('OFM_TEST_NETWORK_BLOCKED: only loopback network access is allowed'), {
  code: 'OFM_TEST_NETWORK_BLOCKED',
})
const isLoopback = host => typeof host === 'string' && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase())
// RFC 2606/6761 reserved names never resolve to a real service. Some suites use
// them as fixture hostnames behind a local proxy; allowing them cannot reach a
// third party. Everything else must be loopback.
const isReservedFixtureHost = host => typeof host === 'string'
  && /(?:^|\.)(?:invalid|test|example|localhost)$/i.test(host)
// The machine's own LAN addresses are used by the TUI/LAN relay suites. They
// are still local; public addresses remain blocked.
const isLanAddress = host => {
  if (typeof host !== 'string') return false
  const value = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (value.startsWith('fe80:')) return true
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)
  if (!match) return false
  const [a, b] = [Number(match[1]), Number(match[2])]
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}
const isAllowedHost = host => isLoopback(host) || isReservedFixtureHost(host) || isLanAddress(host)

function checkHttpTarget(args) {
  const [input, options] = args
  const target = typeof input === 'string' || input instanceof URL
    ? { ...urlToHttpOptions(new URL(input)), ...(typeof options === 'object' && options !== null ? options : {}) }
    : input ?? {}
  if (target.socketPath) return
  if ((target.protocol && !['http:', 'https:'].includes(target.protocol))
    || !isAllowedHost(target.hostname ?? target.host ?? 'localhost')) throw blocked()
}

function childArguments(args, optionsIndex) {
  const parameters = [...args]
  if (process.env.OFM_OFFLINE_PRELOAD_NO_CHILD === '1') return parameters
  const options = typeof parameters[optionsIndex] === 'object' && parameters[optionsIndex] !== null ? parameters[optionsIndex] : {}
  const environment = { ...(options.env ?? process.env) }
  const existing = environment.NODE_OPTIONS ?? ''
  environment.NODE_OPTIONS = existing.includes(preloadOption) ? existing : `${existing} ${preloadOption}`.trim()
  const guardedOptions = { ...options, env: environment }
  if (typeof parameters[optionsIndex] === 'function') parameters.splice(optionsIndex, 0, guardedOptions)
  else parameters[optionsIndex] = guardedOptions
  return parameters
}

if (process.env.OFM_TEST_ALLOW_NETWORK !== '1') {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async function (input, init) {
    let target
    try { target = new URL(input instanceof Request ? input.url : String(input)) } catch { throw blocked() }
    if (!['http:', 'https:'].includes(target.protocol) || !isAllowedHost(target.hostname)) throw blocked()
    // Follow redirects ourselves: the target of every hop must stay loopback.
    // `redirect: 'error'` would also reject legitimate same-origin 3xx probes.
    // Keep the original Request object for the first hop: converting it to a
    // URL string would silently drop its method, headers and body.
    let current = input
    let options = { ...init, redirect: 'manual' }
    const requestedRedirect = init?.redirect ?? 'follow'
    for (let hop = 0; hop <= 5; hop += 1) {
      const response = await originalFetch.call(this, current, options)
      const location = response.headers.get('location')
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response
      // The caller asked to inspect the redirect itself; return it unchanged.
      if (requestedRedirect === 'manual') return response
      const next = new URL(location, target)
      if (!isAllowedHost(next.hostname)) throw blocked()
      if (requestedRedirect === 'error') {
        try { await response.body?.cancel() } catch {}
        throw new TypeError('fetch failed: redirect not allowed')
      }
      try { await response.body?.cancel() } catch {}
      const method = String(options.method ?? 'GET').toUpperCase()
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== 'GET' && method !== 'HEAD')) {
        options = { ...options, method: 'GET', body: undefined }
      }
      current = next
      target = next
    }
    throw blocked()
  }

  for (const module of [http, https]) {
    for (const method of ['request', 'get']) {
      const original = module[method]
      module[method] = function (...args) {
        checkHttpTarget(args)
        return original.apply(this, args)
      }
    }
  }
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = childProcess[method]
    const guardedArguments = args => childArguments(args, ['exec', 'execSync'].includes(method) || !Array.isArray(args[1]) ? 1 : 2)
    const guarded = function (...args) { return original.apply(this, guardedArguments(args)) }
    if (original[promisify.custom]) {
      guarded[promisify.custom] = function (...args) { return original[promisify.custom].apply(this, guardedArguments(args)) }
    }
    childProcess[method] = guarded
  }
  syncBuiltinESMExports()
}
