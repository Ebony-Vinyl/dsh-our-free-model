/**
 * Optional TLS material for the local gateway and its LAN relay.
 *
 * The feedback (#66) is from clients that only accept an `https://` base URL
 * (Qoder custom models are one). Both products read the same two settings:
 *
 *   - `OFM_TLS_CERT` / `OFM_TLS_KEY` environment variables (file paths), or
 *   - `tlsCertPath` / `tlsKeyPath` in settings.json.
 *
 * Empty means HTTP, which stays the default. A half-configured pair is an
 * error rather than a silent downgrade: the caller logs it and keeps the
 * previous listener instead of pretending TLS is on.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createSecureContext } from 'node:tls'

const text = value => typeof value === 'string' ? value.trim() : ''
const first = (...values) => values.map(text).find(value => value !== '') ?? ''

/** Resolve the configured paths without reading them. */
export function tlsPathsOf(settings, env = process.env) {
  return {
    certPath: first(env.OFM_TLS_CERT, settings?.tlsCertPath),
    keyPath: first(env.OFM_TLS_KEY, settings?.tlsKeyPath),
  }
}

/**
 * Load `{ key, cert }` PEM buffers, or `null` when TLS is not configured.
 *
 * @param {object} settings
 * @param {{env?: NodeJS.ProcessEnv, readFile?: typeof fs.readFileSync}} [options]
 * @returns {{key: Buffer, cert: Buffer} | null}
 */
export function resolveTls(settings, { env = process.env, readFile = fs.readFileSync } = {}) {
  const { certPath, keyPath } = tlsPathsOf(settings, env)
  if (certPath === '' && keyPath === '') return null
  if (certPath === '' || keyPath === '') {
    throw Object.assign(new Error('TLS needs both a certificate and a key path'), { code: 'TLS_INCOMPLETE' })
  }
  for (const [label, file] of [['certificate', certPath], ['key', keyPath]]) {
    if (!path.isAbsolute(file)) {
      throw Object.assign(new Error(`TLS ${label} path must be absolute`), { code: 'TLS_PATH' })
    }
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      throw Object.assign(new Error(`TLS ${label} file cannot be read`), { code: 'TLS_FILE' })
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > 1024 * 1024) {
      throw Object.assign(new Error(`TLS ${label} file is not a usable PEM file`), { code: 'TLS_FILE' })
    }
  }
  let key
  let cert
  try {
    key = readFile(keyPath)
    cert = readFile(certPath)
  } catch {
    throw Object.assign(new Error('TLS certificate or key cannot be read'), { code: 'TLS_FILE' })
  }
  // `https.createServer` would reject a malformed PEM or a mismatched pair, but
  // only after the caller has already closed its previous listener. Validate
  // the exact bytes here so both products can keep serving HTTP and report the
  // configuration error instead of going dark.
  try {
    createSecureContext({ key, cert })
  } catch {
    throw Object.assign(new Error('TLS certificate and key are not a usable pair'), { code: 'TLS_PEM' })
  }
  return { key, cert }
}
