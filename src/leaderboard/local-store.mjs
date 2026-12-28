/** Dedicated instance of the existing encrypted credential vault, never the
 * extension account store. No profile, device flow or usage is persisted. */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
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

  async #open() {
    this.#vault ??= openVault({ directory: this.directory })
    return this.#vault
  }

  async read(now) {
    if (!fs.existsSync(this.file)) return null
    try {
      const { state } = await this.#open()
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

  write(session) {
    const record = session && { token: session.token, expiresAt: String(session.expiresAt), scope: this.scope }
    const commit = async () => {
      const vault = await this.#open()
      const state = vault.state
      const packageSecrets = record ? { leaderboard: record } : {}
      try {
        await vault.persist({ ...state, revision: ++state.revision, packageSecrets })
      } catch {
        // Do not resurrect a revoked token after a failed atomic replacement.
        if (record) throw new LeaderboardError('UNAVAILABLE')
        await fs.promises.rm(this.file, { force: true })
      }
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
