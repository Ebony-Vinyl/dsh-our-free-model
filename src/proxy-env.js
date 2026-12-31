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

export function proxyBypassed(target, patterns, windows = false) {
  const hostname = target.hostname.toLowerCase()
  const port = target.port || (target.protocol === 'https:' ? '443' : '80')
  return String(patterns ?? '').split(/[;,\s]+/).filter(Boolean).some(raw => {
    let pattern = raw.toLowerCase()
    if (pattern === '*') return true
    if (windows && pattern === '<local>') return !hostname.includes('.') && !hostname.includes(':')
    const withPort = /^(.*):(\d+)$/.exec(pattern)
    if (withPort) {
      if (withPort[2] !== port) return false
      pattern = withPort[1]
    }
    if (pattern.includes('*')) {
      const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
      return new RegExp(`^${escaped}$`, 'i').test(hostname)
    }
    const domain = pattern.replace(/^\./, '')
    return hostname === domain || (!windows && hostname.endsWith(`.${domain}`))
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
