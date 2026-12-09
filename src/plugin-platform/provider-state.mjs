// Host-owned, non-credential provider state. No filesystem capability is handed
// to a provider. Account scope, keys, revisions and deletion epochs are enforced.
import fs from 'node:fs/promises'
import path from 'node:path'
import { accountKey, assertContract } from '../../packages/plugin-sdk/src/index.mjs'
import { preparePrivateDirectory, assertPlainFile, verifyPrivatePaths, acquireAuthorityLock } from './auth/security.mjs'
import { platformError } from './capabilities.mjs'

const FORMAT = 'ofm-provider-state/1', MAX_BYTES = 8 * 1024 * 1024
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const fail = code => { throw platformError(code) }
const clone = value => structuredClone(value)
const cancelled = signal => { if (signal?.aborted) fail('HOST_STATE_CANCELLED') }
const keyOf = (scope, key) => {
  try { assertContract('AccountRef', scope) } catch { fail('HOST_STATE_INVALID_SCOPE') }
  if (typeof key !== 'string' || !keyPattern.test(key)) fail('HOST_STATE_INVALID_KEY')
  return JSON.stringify([accountKey(scope), key])
}
function valueOf(value) {
  try { assertContract('JsonValue', value) } catch { fail('HOST_STATE_INVALID_VALUE') }
  if (Buffer.byteLength(JSON.stringify(value)) > 256 * 1024) fail('HOST_STATE_VALUE_TOO_LARGE')
  const inspect = (row, depth = 0) => {
    if (depth > 32) fail('HOST_STATE_VALUE_TOO_DEEP')
    if (Array.isArray(row)) for (const child of row) inspect(child, depth + 1)
    else if (row && typeof row === 'object') for (const [key, child] of Object.entries(row)) {
      if (/(?:token|secret|password|authorization|credential|cookie|api[-_]?key|refresh|private[-_]?key|jwt)/i.test(key)) fail('HOST_STATE_CREDENTIAL_FIELD_DENIED')
      inspect(child, depth + 1)
    }
  }
  inspect(value)
  return clone(value)
}
async function absolute(value) {
  const resolved = path.resolve(value), anchor = path.parse(resolved).root
  let cursor = anchor
  for (const part of path.relative(anchor, resolved).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    const stat = await fs.lstat(cursor).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
    if (stat?.isSymbolicLink()) fail('HOST_STATE_UNSAFE')
  }
  return resolved
}
function validate(document) {
  if (document?.format !== FORMAT || !Number.isSafeInteger(document.revision) || document.revision < 0 || !Array.isArray(document.rows) || document.rows.length > 4096 || !document.epochs || typeof document.epochs !== 'object' || Array.isArray(document.epochs)) fail('HOST_STATE_CORRUPT')
  const seen = new Set()
  for (const row of document.rows) {
    const key = keyOf(row.scope, row.key)
    if (seen.has(key) || !Number.isSafeInteger(row.revision) || row.revision < 1) fail('HOST_STATE_CORRUPT')
    seen.add(key); valueOf(row.value)
  }
  if (Object.keys(document.epochs).length > 4096) fail('HOST_STATE_CORRUPT')
  for (const [packageId, epoch] of Object.entries(document.epochs)) {
    keyOf({ packageId, providerId: 'scope', accountId: 'scope' }, 'epoch')
    if (typeof epoch !== 'string' || !/^[a-f0-9-]{36}$/.test(epoch)) fail('HOST_STATE_CORRUPT')
  }
  return document
}

export async function openProviderState({ directory }) {
  let root, release, document, faulted = false, closing = false, tail = Promise.resolve(), closingPromise
  const leases = new Map(), active = new Set(), lifetime = new AbortController()
  try {
    await absolute(directory)
    root = await preparePrivateDirectory(directory)
    if (root !== path.resolve(directory)) fail('HOST_STATE_UNSAFE')
    release = await acquireAuthorityLock(root)
    const file = path.join(root, 'state.json'), stage = path.join(root, '.state.next')
    const exists = target => fs.lstat(target).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
    const original = await exists(file)
    if (original) {
      await assertPlainFile(file); await verifyPrivatePaths([root, file])
      if (original.size > MAX_BYTES) fail('HOST_STATE_CORRUPT')
      try { document = validate(JSON.parse(await fs.readFile(file, 'utf8'))) } catch { fail('HOST_STATE_CORRUPT') }
    } else document = { format: FORMAT, revision: 0, epochs: {}, rows: [] }
    if (await exists(stage)) { await assertPlainFile(stage); await fs.unlink(stage) }
    const assertOpen = () => { if (closing) fail('HOST_STATE_CLOSED'); if (faulted) fail('HOST_STATE_COMMIT_UNCERTAIN') }
    const enqueue = operation => {
      assertOpen()
      const pending = tail.then(() => { assertOpen(); return operation() })
      tail = pending.catch(() => {})
      return pending
    }
    async function persist(draft) {
      validate(draft)
      const bytes = JSON.stringify(draft)
      if (Buffer.byteLength(bytes) > MAX_BYTES) fail('HOST_STATE_LIMIT')
      await absolute(root); await assertPlainFile(root, { directory: true }); await verifyPrivatePaths([root])
      if (await exists(file)) await assertPlainFile(file)
      let handle, created = false, renamed = false
      try {
        handle = await fs.open(stage, 'wx', 0o600); created = true
        await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null
        await fs.rename(stage, file); renamed = true
        if (process.platform !== 'win32') { const parent = await fs.open(root, 'r'); try { await parent.sync() } finally { await parent.close() } }
        document = draft
      } catch {
        if (renamed) { faulted = true; fail('HOST_STATE_COMMIT_UNCERTAIN') }
        fail('HOST_STATE_WRITE_FAILED')
      } finally { await handle?.close().catch(() => {}); if (created && !renamed) await fs.unlink(stage).catch(() => {}) }
    }
    if (!original) await persist(document)
    const find = (scope, key) => document.rows.find(row => keyOf(row.scope, row.key) === keyOf(scope, key))
    const view = row => row ? { revision: row.revision, value: clone(row.value) } : { revision: 0, value: null }
    const api = {
      bind(scope, { signal, guard = () => {} } = {}) {
        assertOpen()
        scope = clone(scope); keyOf(scope, 'binding')
        const boundEpoch = document.epochs[scope.packageId] ?? null
        const check = activeSignal => {
          assertOpen(); cancelled(signal); cancelled(activeSignal)
          if ((document.epochs[scope.packageId] ?? null) !== boundEpoch) fail('HOST_STATE_EPOCH_REVOKED')
          guard()
        }
        return Object.freeze({
          async read(key) { check(); keyOf(scope, key); await tail; check(); return view(find(scope, key)) },
          compareAndSwap(key, expectedRevision, value) {
            check(); keyOf(scope, key); const safeValue = valueOf(value)
            if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision === Number.MAX_SAFE_INTEGER) fail('HOST_STATE_INVALID_REVISION')
            return enqueue(async () => {
              check(); const row = find(scope, key)
              if ((row?.revision ?? 0) !== expectedRevision) fail('HOST_STATE_REVISION_CONFLICT')
              const draft = clone(document), index = draft.rows.findIndex(item => keyOf(item.scope, item.key) === keyOf(scope, key))
              const next = { scope, key, revision: expectedRevision + 1, value: safeValue }
              if (index < 0) draft.rows.push(next); else draft.rows[index] = next
              draft.revision++; check(); await persist(draft); return view(next)
            })
          },
          withActionLease(key, handler) {
            check(); const leaseKey = keyOf(scope, key)
            if (typeof handler !== 'function') fail('HOST_STATE_INVALID_HANDLER')
            const controller = new AbortController(), combined = AbortSignal.any([lifetime.signal, controller.signal, ...(signal ? [signal] : [])])
            const previous = leases.get(leaseKey)?.promise ?? Promise.resolve()
            const work = previous.catch(() => {}).then(async () => { check(combined); return handler(Object.freeze({ signal: combined })) })
            // Retain ownership until the actual handler settles, even when its
            // caller has cancelled. A late callback cannot commit through guard.
            leases.set(leaseKey, { promise: work, controller, packageId: scope.packageId }); active.add(work)
            work.finally(() => { active.delete(work); if (leases.get(leaseKey)?.promise === work) leases.delete(leaseKey) }).catch(() => {})
            return work
          },
        })
      },
      reconcilePackagePurges(epochs) {
        valueOf(epochs)
        validate({ format: FORMAT, revision: 0, rows: [], epochs })
        return enqueue(async () => {
          const changed = Object.entries(epochs).filter(([id, epoch]) => document.epochs[id] !== epoch)
          if (!changed.length) return
          const ids = new Set(changed.map(([id]) => id)), draft = clone(document)
          for (const lease of leases.values()) if (ids.has(lease.packageId)) lease.controller.abort(platformError('HOST_STATE_EPOCH_REVOKED'))
          draft.rows = draft.rows.filter(row => !ids.has(row.scope.packageId))
          for (const [id, epoch] of changed) draft.epochs[id] = epoch
          draft.revision++; await persist(draft)
        })
      },
      status: () => ({ records: document.rows.length, revision: document.revision, leases: active.size, faulted, closed: closing }),
      close() {
        if (!closingPromise) {
          closing = true; lifetime.abort(platformError('HOST_STATE_CLOSED'))
          closingPromise = (async () => { await Promise.allSettled([...active]); await tail; await release(); release = null })()
        }
        return closingPromise
      },
    }
    return api
  } catch (error) {
    await release?.().catch(() => {})
    if (typeof error.code === 'string' && error.code.startsWith('HOST_STATE_')) throw error
    const wrapped = platformError('HOST_STATE_UNSAFE')
    wrapped.cause = error
    throw wrapped
  }
}
