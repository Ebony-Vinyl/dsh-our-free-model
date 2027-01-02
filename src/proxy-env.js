/**
 * Shared environment / Windows-system proxy resolution.
 *
 * Both the EAC lane and the updater need the same precedence: the process
 * environment first, then the current user's manual Windows proxy (the one
 * the browser uses). Keeping one implementation here means a proxy that lets
 * the user's browser reach GitHub also lets the updater reach it.
 *
 * @module src/proxy-env.js
 */

import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const PROXY_SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks5h:'])

/** Canonical spelling of a host for NO_PROXY comparison: IPv6 literals are
 * compressed so `::1` and `0:0:0:0:0:0:0:1` match each other, while a URL
 * hostname keeps its brackets. */
function canonicalHost(hostname) {
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
  if (!bare.includes(':')) return bare
  if (bare.includes('%')) return null
  try {
    return new URL(`http://[${bare}]`).hostname.slice(1, -1)
  } catch {
    return null
  }
}

export function proxyBypassed(target, patterns, windows = false) {
  const hostname = target.hostname.toLowerCase()
  const address = canonicalHost(hostname)
  const port = target.port || (target.protocol === 'https:' ? '443' : '80')
  return String(patterns ?? '').split(/[;,\s]+/).filter(Boolean).some(raw => {
    let pattern = raw.toLowerCase()
    if (pattern === '*') return true
    if (windows && pattern === '<local>') return !hostname.includes('.') && !hostname.includes(':')
    // A bracketed IPv6 literal, optionally qualified with a port.
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(pattern)
    if (bracketed) {
      if (bracketed[2] !== undefined && bracketed[2] !== port) return false
      const literal = canonicalHost(bracketed[1])
      return literal !== null && literal === address
    }
    // Two or more colons without brackets mean an IPv6 literal, never
    // host:port. Reading `::1` as host ":" on port 1 silently lost the bypass
    // and sent loopback traffic through the proxy.
    if ((pattern.match(/:/g) ?? []).length >= 2) {
      const literal = canonicalHost(pattern)
      return literal !== null && literal === address
    }
    const withPort = /^(.*):(\d+)$/.exec(pattern)
    if (withPort) {
      if (withPort[2] !== port) return false
      pattern = withPort[1]
    }
    const host = address ?? hostname
    if (pattern.includes('*')) {
      const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
      return new RegExp(`^${escaped}$`, 'i').test(host)
    }
    const domain = pattern.replace(/^\./, '')
    return host === domain || (!windows && host.endsWith(`.${domain}`))
  })
}

export function parseWindowsProxy(output) {
  const value = name => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+)$`, 'mi').exec(output)?.[1]?.trim() ?? ''
  if (Number(value('ProxyEnable')) !== 1 || value('ProxyServer') === '') return null
  return { server: value('ProxyServer'), bypass: value('ProxyOverride') }
}

export async function readWindowsProxy() {
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
  try {
    const { stdout } = await promisify(execFile)(executable, [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { windowsHide: true, timeout: 2000, maxBuffer: 64 * 1024, encoding: 'utf8' })
    return parseWindowsProxy(stdout)
  } catch (cause) {
    throw Object.assign(new Error('Windows system proxy settings could not be read', { cause }), { code: 'EAC_SYSTEM_PROXY_UNAVAILABLE' })
  }
}

export function windowsProxyFor(target, config) {
  if (proxyBypassed(target, config.bypass, true)) return null
  if (!config.server.includes('=')) return config.server
  const entries = new Map(config.server.split(';').map(row => {
    const at = row.indexOf('=')
    return [row.slice(0, at).trim().toLowerCase(), row.slice(at + 1).trim()]
  }))
  return entries.get(target.protocol.slice(0, -1)) ?? null
}

export function proxyOutlet(address) {
  if (!address) return null
  const text = String(address)
  return { kind: 'url', url: new URL(text.includes('://') ? text : `http://${text}`) }
}

export function supportedProxy(address) {
  try {
    const outlet = proxyOutlet(address)
    return PROXY_SCHEMES.has(outlet?.url.protocol) ? outlet : null
  } catch { return null }
}

/**
 * The proxy address named by HTTPS_PROXY / HTTP_PROXY / ALL_PROXY, minus
 * anything NO_PROXY excludes; or null when the environment names none.
 */
export function environmentProxy(target, env = process.env) {
  const address = (target.protocol === 'https:' ? env.HTTPS_PROXY ?? env.https_proxy : env.HTTP_PROXY ?? env.http_proxy)
    ?? env.ALL_PROXY ?? env.all_proxy
  if (!address) return null
  if (proxyBypassed(target, env.NO_PROXY ?? env.no_proxy ?? '')) return null
  return address
}
