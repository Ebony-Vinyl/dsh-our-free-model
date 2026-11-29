import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { accountKey, assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { assertPlainFile, preparePrivateDirectory, verifyPrivatePaths, acquireAuthorityLock } from './security.mjs'
import { AuthError, fail } from './errors.mjs'

const FORMAT = 'ofm-private-auth/1'
const AAD = Buffer.from(FORMAT)
const MAX_BYTES = 16 * 1024 * 1024

function validateDocument(state) {
  if (state?.version !== 1) fail('AUTH_STORAGE_VERSION')
  if (!Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.accounts) || !Array.isArray(state.sessions) || state.accounts.length > 4096 || state.sessions.length > 512) fail('AUTH_STORAGE_CORRUPT')
  if (state.packagePurges !== undefined) {
    if (!state.packagePurges || typeof state.packagePurges !== 'object' || Array.isArray(state.packagePurges) || Object.keys(state.packagePurges).length > 4096) fail('AUTH_STORAGE_CORRUPT')
    for (const [packageId, epoch] of Object.entries(state.packagePurges)) {
      try { assertContract('AccountRef', { packageId, providerId: 'scope', accountId: 'scope' }) } catch { fail('AUTH_STORAGE_CORRUPT') }
      if (typeof epoch !== 'string' || !/^[a-f0-9-]{36}$/.test(epoch)) fail('AUTH_STORAGE_CORRUPT')
    }
  }
  if (state.packageSecrets !== undefined) {
    if (!state.packageSecrets || typeof state.packageSecrets !== 'object' || Array.isArray(state.packageSecrets) || Object.keys(state.packageSecrets).length > 4096) fail('AUTH_STORAGE_CORRUPT')
    for (const [packageId, values] of Object.entries(state.packageSecrets)) {
      try { assertContract('AccountRef', { packageId, providerId: 'scope', accountId: 'scope' }); validateCredential({ secrets: values }) } catch { fail('AUTH_STORAGE_CORRUPT') }
    }
  }
  const refs = new Set(), sessions = new Set()
  try {
    for (const row of state.accounts) {
      assertContract('AccountSummary', row.summary)
      const key = accountKey(row.summary.accountRef)
      if (refs.has(key) || row.summary.revision < 1 || (row.summary.credential === null) !== (row.credential === null)) fail('AUTH_STORAGE_CORRUPT')
      refs.add(key)
      if (row.credential !== null) validateCredential(row.credential)
    }
    for (const row of state.sessions) {
      assertContract('AuthSession', row.public)
      if (sessions.has(row.public.transactionId)) fail('AUTH_STORAGE_CORRUPT')
      sessions.add(row.public.transactionId)
      assertContract('AuthMethod', row.method)
      if (row.public.methodId !== row.method.id || typeof row.methodDigest !== 'string') fail('AUTH_STORAGE_CORRUPT')
      assertContract('JsonValue', row.privateState)
    }
  } catch (error) { throw error instanceof AuthError ? error : new AuthError('AUTH_STORAGE_CORRUPT') }
  return state
}

export function validateCredential(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['secrets', 'expiresAt'].includes(key))) fail('AUTH_ADAPTER_INVALID')
  const secrets = value.secrets
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets) || !Object.keys(secrets).length || Object.keys(secrets).length > 64) fail('AUTH_ADAPTER_INVALID')
  for (const [key, secret] of Object.entries(secrets)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key) || typeof secret !== 'string' || secret.length < 1 || secret.length > 64 * 1024) fail('AUTH_ADAPTER_INVALID')
  }
  if (value.expiresAt !== undefined && (!Number.isSafeInteger(value.expiresAt) || value.expiresAt < 0)) fail('AUTH_ADAPTER_INVALID')
  return structuredClone(value)
}

export async function openVault(options) {
  let directory, release, key, faulted = false
  try {
    directory = await preparePrivateDirectory(options.directory)
    release = await acquireAuthorityLock(directory)
    const keyFile = path.join(directory, 'master.key')
    const file = path.join(directory, 'vault.json')
    const next = path.join(directory, '.vault.next')
    const exists = async target => {
      try { return await fs.lstat(target) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    }
    const vaultExists = await exists(file)
    if (!(await exists(keyFile))) {
      if (vaultExists) fail('AUTH_STORAGE_CORRUPT')
      const handle = await fs.open(keyFile, 'wx', 0o600)
      const generated = randomBytes(32)
      try { await handle.writeFile(generated); await handle.sync() } finally { generated.fill(0); await handle.close() }
    }
    await assertPlainFile(keyFile)
    await verifyPrivatePaths([directory, keyFile, ...(vaultExists ? [file] : [])])
    key = await fs.readFile(keyFile)
    if (key.length !== 32) fail('AUTH_STORAGE_CORRUPT')
    let state = { version: 1, revision: 0, accounts: [], sessions: [] }
    if (vaultExists) {
      if (vaultExists.size > MAX_BYTES) fail('AUTH_STORAGE_CORRUPT')
      let envelope
      try { envelope = JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail('AUTH_STORAGE_CORRUPT') }
      if (envelope?.format !== FORMAT || envelope.version !== 1) fail('AUTH_STORAGE_VERSION')
      try {
        if (envelope.algorithm !== 'aes-256-gcm' || !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.ciphertext)) fail('AUTH_STORAGE_CORRUPT')
        const iv = Buffer.from(envelope.iv, 'base64'), tag = Buffer.from(envelope.tag, 'base64')
        if (iv.length !== 12 || tag.length !== 16) fail('AUTH_STORAGE_CORRUPT')
        const decipher = createDecipheriv('aes-256-gcm', key, iv)
        decipher.setAAD(AAD); decipher.setAuthTag(tag)
        const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()])
        try { state = validateDocument(JSON.parse(plaintext.toString('utf8'))) } finally { plaintext.fill(0) }
      } catch (error) { throw error instanceof AuthError ? error : new AuthError('AUTH_STORAGE_CORRUPT') }
    }
    const orphan = await exists(next)
    if (orphan) {
      // Never promote an uncommitted staging file after a crash.
      await assertPlainFile(next)
      await fs.unlink(next)
    }
    const persist = async draft => {
      if (faulted) fail('AUTH_COMMIT_UNCERTAIN')
      validateDocument(draft)
      const plaintext = Buffer.from(JSON.stringify(draft))
      if (plaintext.length > MAX_BYTES / 2) { plaintext.fill(0); fail('AUTH_INVALID_INPUT') }
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(AAD)
      let encrypted
      try { encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]) } finally { plaintext.fill(0) }
      const envelope = JSON.stringify({ format: FORMAT, version: 1, algorithm: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: encrypted.toString('base64') })
      let handle, ownStaging = false, renamed = false
      try {
        handle = await fs.open(next, 'wx', 0o600); ownStaging = true
        await handle.writeFile(envelope); await handle.sync(); await handle.close(); handle = null
        await fs.rename(next, file); renamed = true
        if (process.platform !== 'win32') {
          const parent = await fs.open(directory, 'r')
          try { await parent.sync() } finally { await parent.close() }
        }
      } catch {
        if (renamed) { faulted = true; fail('AUTH_COMMIT_UNCERTAIN') }
        fail('AUTH_STORAGE_WRITE_FAILED')
      } finally {
        await handle?.close().catch(() => {})
        if (ownStaging && !renamed) await fs.unlink(next).catch(() => {})
      }
    }
    if (!vaultExists) await persist(state)
    return {
      state, persist,
      health: () => ({ storage: 'encrypted-file', encryption: 'aes-256-gcm', keyProtection: process.platform === 'win32' ? 'windows-user-system-dacl' : 'posix-owner-0600', durability: process.platform === 'win32' ? 'file-fsync-atomic-rename' : 'file-and-directory-fsync-atomic-rename', faulted }),
      close: async () => { key.fill(0); await release() },
    }
  } catch (error) {
    key?.fill(0)
    if (release) await release().catch(() => {})
    throw error instanceof AuthError ? error : new AuthError('AUTH_STORAGE_READ_FAILED')
  }
}
