import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import dns from 'node:dns'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { promisify } from 'node:util'
import { urlToHttpOptions } from 'node:url'

const preloadOption = `--import "${new URL('./offline-preload.mjs', import.meta.url).href}"`
const blocked = () => Object.assign(new Error('OFM_TEST_NETWORK_BLOCKED: only loopback network access is allowed'), {
  code: 'OFM_TEST_NETWORK_BLOCKED',
})
const isLoopback = host => typeof host === 'string' && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase())

function checkHttpTarget(args) {
  const [input, options] = args
  const target = typeof input === 'string' || input instanceof URL
    ? { ...urlToHttpOptions(new URL(input)), ...(typeof options === 'object' && options !== null ? options : {}) }
    : input ?? {}
  if (target.socketPath) return
  if ((target.protocol && !['http:', 'https:'].includes(target.protocol))
    || !isLoopback(target.hostname ?? target.host ?? 'localhost')) throw blocked()
}

function checkSocketTarget(args) {
  const parameters = Array.isArray(args[0]) ? args[0] : args
  const [input, host] = parameters
  if (input && typeof input === 'object') {
    if (input.path) return
    if (!isLoopback(input.host ?? 'localhost')) throw blocked()
  } else if (!(typeof input === 'string' && !/^\d+$/.test(input)) && !isLoopback(typeof host === 'string' ? host : 'localhost')) {
    throw blocked()
  }
}

function childArguments(args, optionsIndex) {
  const parameters = [...args]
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
    if (!['http:', 'https:'].includes(target.protocol) || !isLoopback(target.hostname)) throw blocked()
    return originalFetch.call(this, input, { ...init, redirect: 'error' })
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
  for (const [owner, method] of [[net, 'connect'], [net, 'createConnection'], [net.Socket.prototype, 'connect']]) {
    const original = owner[method]
    owner[method] = function (...args) {
      checkSocketTarget(args)
      return original.apply(this, args)
    }
  }

  const originalLookup = dns.lookup
  dns.lookup = function (hostname, ...args) {
    if (isLoopback(hostname)) return originalLookup.call(this, hostname, ...args)
    const callback = args.at(-1)
    if (typeof callback !== 'function') throw blocked()
    queueMicrotask(() => callback(blocked()))
  }
  dns.lookup[promisify.custom] = function (hostname, ...args) {
    return dns.promises.lookup(hostname, ...args)
  }
  const originalPromiseLookup = dns.promises.lookup
  dns.promises.lookup = function (hostname, ...args) {
    return isLoopback(hostname) ? originalPromiseLookup.call(this, hostname, ...args) : Promise.reject(blocked())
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
