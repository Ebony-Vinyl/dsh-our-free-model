import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { openAuthAuthority } from '../../../src/plugin-platform/auth/index.mjs'
import { safeAbsolute } from '../../../src/plugin-platform/sources/security.mjs'
import { fail } from '../contracts.mjs'
import { HF_TOKEN_KEY } from '../market/hf.mjs'

const SCOPE = 'ofm-local-hub'
export const QQ_CREDENTIALS_KEY = 'connectors.qq.official.credentials.v1'
const STATE_KEY = 'connectors.qq.official.state-key.v1'

// Reuses the native encrypted auth authority and its single-writer lock. No
// credential plaintext is put in the public hub store or legacy channel file.
// Opening is lazy: boot/status cannot read a credential or create a key.
export function createHubSecrets({ dataDir, signal } = {}) {
  let opening, authority, stateKeyReady, closed = false, closing
  const active = new Set()
  const check = () => { if (closed) fail('LH_CLOSED', 503); if (signal?.aborted) fail('LH_CANCELLED') }
  const getAuthority = () => {
    check()
    opening ??= openAuthAuthority({
      directory: safeAbsolute(path.join(dataDir, 'state', 'host-auth')),
      policy: (scope, action) => action === 'package-secrets' && scope.packageId === SCOPE && [QQ_CREDENTIALS_KEY, HF_TOKEN_KEY, STATE_KEY].includes(scope.secretName),
    }).then(value => { authority = value; return value }).catch(() => fail('LH_NOT_READY', 503))
    return opening
  }
  function operate(fn) {
    check()
    const task = (async () => { const auth = await getAuthority(); check(); const result = await fn(auth); check(); return result })()
    active.add(task)
    task.finally(() => active.delete(task)).catch(() => {})
    return task
  }
  const key = value => { if (value !== QQ_CREDENTIALS_KEY && value !== HF_TOKEN_KEY) fail('LH_FORBIDDEN', 403); return value }
  const secrets = Object.freeze({
    set(name, value) {
      key(name)
      if (typeof value !== 'string' || !value || value.length > 65536) fail('LH_INVALID_INPUT')
      return operate(auth => auth.setPackageSecret(SCOPE, name, value))
    },
    get(name) { key(name); return operate(auth => auth.withPackageSecret(SCOPE, name, value => value)) },
    delete(name) { key(name); return operate(auth => auth.setPackageSecret(SCOPE, name, null)) },
  })
  return Object.freeze({
    secrets,
    withStateKey(lease) {
      if (typeof lease !== 'function') fail('LH_INVALID_INPUT')
      return operate(async auth => {
        stateKeyReady ??= (async () => {
          let encoded = await auth.withPackageSecret(SCOPE, STATE_KEY, value => value)
          if (encoded === null) {
            const generated = randomBytes(32)
            try { encoded = generated.toString('base64'); await auth.setPackageSecret(SCOPE, STATE_KEY, encoded) }
            finally { generated.fill(0) }
          }
          if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) fail('LH_STORAGE_UNSAFE', 500)
          return encoded
        })()
        const bytes = Buffer.from(await stateKeyReady, 'base64')
        try { check(); return await lease(bytes) } finally { bytes.fill(0) }
      })
    },
    close() {
      closing ??= (async () => {
        closed = true
        await Promise.allSettled([...active])
        await opening?.catch(() => {})
        await authority?.close()
        stateKeyReady = null
      })()
      return closing
    },
  })
}
