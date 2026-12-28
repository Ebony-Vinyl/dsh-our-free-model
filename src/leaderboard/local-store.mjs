/** Dedicated instance of the existing encrypted credential vault, never the
 * extension account store. No profile, device flow or usage is persisted. */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { acquireAuthorityLock, assertPlainFile, preparePrivateDirectory, verifyPrivatePaths } from '../plugin-platform/auth/security.mjs'
import { openVault } from '../plugin-platform/auth/vault.mjs'
import { LeaderboardError, validToken } from './client.mjs'

const LEGACY_FILE = 'leaderboard.json'

export class LeaderboardLocalStore {
  #vault
  #pending = Promise.resolve()

  constructor(dataDir, endpoint) {
    this.directory = path.join(dataDir, 'leaderboard-auth')
    this.file = path.join(this.directory, 'vault.json')
    this.scope = createHash('sha256').update(endpoint).digest('hex')
    // The old file contained a reusable plaintext session and a pending device
    // secret. Invalidate both on upgrade, including abandoned staging files.
    if (fs.existsSync(dataDir)) {
      for (const name of fs.readdirSync(dataDir)) {
        if (name === LEGACY_FILE || /^leaderboard\.json\.\d+\.[a-f0-9]{8}\.tmp$/.test(name)) {
          fs.rmSync(path.join(dataDir, name), { force: true })
        }
      }
    }
  }

  async #load(recover) {
    const options = { directory: this.directory }
    if (!recover || !fs.existsSync(this.file)) return openVault(options)
    const before = await fs.promises.lstat(this.file)
    try { return await openVault(options) } catch (cause) {
      // openVault releases its lock on failure. Reacquire it and check that
      // nobody repaired/replaced the file in between. Never remove a lock,
      // directory, unsupported vault version or unrelated credential.
      if (!['AUTH_STORAGE_CORRUPT', 'AUTH_STORAGE_VERSION'].includes(cause.code)) throw cause
      const directory = await preparePrivateDirectory(this.directory)
      const release = await acquireAuthorityLock(directory)
      try {
        const file = path.join(directory, 'vault.json')
        const key = path.join(directory, 'master.key')
        const after = await assertPlainFile(file)
        const keyStat = await assertPlainFile(key, { missing: true })
        if (['dev', 'ino', 'size', 'ctimeMs'].some(field => before[field] !== after[field])) throw cause
        await verifyPrivatePaths([directory, file, ...(keyStat ? [key] : [])])
        // A JSON value without an envelope (e.g. {}) is also corrupt. Leave
        // identifiable formats/versions to their own host, even on logout.
        if (cause.code === 'AUTH_STORAGE_VERSION') {
          const envelope = JSON.parse(await fs.promises.readFile(file, 'utf8'))
          if (envelope?.format !== undefined || envelope?.version !== undefined) throw cause
        }
        await fs.promises.unlink(file)
        if (keyStat && keyStat.size !== 32) await fs.promises.unlink(key)
      } finally { await release() }
      return openVault(options)
    }
  }

  async #open(recover = false) {
    this.#vault ??= this.#load(recover).catch(cause => {
      this.#vault = undefined
      throw cause
    })
    return this.#vault
  }

  async read(now, recover = false) {
    try {
      if (!fs.existsSync(this.file) && !fs.existsSync(path.join(this.directory, '.authority.lock'))) return null
      const { state } = await this.#open(recover)
      const saved = state.packageSecrets?.leaderboard
      delete state.packageSecrets
      if (!saved) return null
      const expiresAt = Number(saved.expiresAt)
      if (saved.scope !== this.scope || !validToken(saved.token) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) {
        await this.write(null)
        return null
      }
      return { token: saved.token, expiresAt }
    } catch {
      throw new LeaderboardError('UNAVAILABLE')
    }
  }

  write(session, { loginActive } = {}) {
    const record = session && { token: session.token, expiresAt: String(session.expiresAt), scope: this.scope }
    const commit = async () => {
      const vault = await this.#open()
      // Opening and locking the vault may outlast the device flow.
      if (loginActive && !loginActive()) return false
      const state = vault.state
      const packageSecrets = record ? { leaderboard: record } : {}
      try {
        await vault.persist({ ...state, revision: state.revision + 1, packageSecrets })
        state.revision++
      } catch {
        // A failed directory fsync can occur after rename. Do not leave a
        // discarded first login on disk, or reuse a faulted authority.
        const faulted = vault.health().faulted
        try {
          if (!record || (loginActive && faulted)) await fs.promises.rm(this.file, { force: true })
        } finally {
          if (faulted) {
            this.#vault = undefined
            await vault.close()
          }
        }
        if (record) throw new LeaderboardError('UNAVAILABLE')
      }
      return true
    }
    const writing = this.#pending.then(commit).catch(() => { throw new LeaderboardError('UNAVAILABLE') })
    this.#pending = writing.catch(() => {})
    return writing
  }

  async close() {
    await this.#pending
    const vault = await this.#vault?.catch(() => null)
    await vault?.close()
  }
}
