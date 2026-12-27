/**
 * The host's private leaderboard state: session and consent/profile cache.
 * No usage, revisions or upload queue exists here; EAC token accounting is
 * server-side.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { restrictPermissions } from '../open-external.js'

export const LEADERBOARD_FILE = 'leaderboard.json'
export const LEADERBOARD_STORE_VERSION = 1

const empty = () => ({
  version: LEADERBOARD_STORE_VERSION,
  endpoint: '',
  session: null,
  device: null,
  lastError: null,
})

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value, max = 200) => typeof value === 'string' && value.length <= max ? value : ''

function normalize(input) {
  const value = isRecord(input) ? input : {}
  const session = isRecord(value.session) && text(value.session.token, 4096) !== ''
    ? {
        token: text(value.session.token, 4096),
        createdAt: Number.isFinite(value.session.createdAt) ? value.session.createdAt : 0,
        user: isRecord(value.session.user) ? value.session.user : null,
      }
    : null
  const device = isRecord(value.device) && text(value.device.deviceCode, 4096) !== ''
    ? {
        deviceCode: text(value.device.deviceCode, 4096),
        userCode: text(value.device.userCode, 64),
        verificationUri: text(value.device.verificationUri, 2048),
        expiresAt: Number.isFinite(value.device.expiresAt) ? value.device.expiresAt : 0,
        interval: Number.isFinite(value.device.interval) ? Math.max(1, Math.min(60, value.device.interval)) : 5,
      }
    : null
  return {
    version: LEADERBOARD_STORE_VERSION,
    endpoint: text(value.endpoint, 2048),
    session,
    device,
    lastError: isRecord(value.lastError) && text(value.lastError.code, 64) !== ''
      ? { code: text(value.lastError.code, 64), message: text(value.lastError.message, 300), at: Number.isFinite(value.lastError.at) ? value.lastError.at : 0 }
      : null,
  }
}

export class LeaderboardLocalStore {
  constructor(dataDir, { file = path.join(dataDir, LEADERBOARD_FILE) } = {}) {
    this.file = file
    this.value = empty()
    this.load()
  }

  load() {
    try {
      this.value = normalize(JSON.parse(fs.readFileSync(this.file, 'utf8')))
    } catch {
      this.value = empty()
    }
    return this.value
  }

  get() {
    return this.value
  }

  write(next) {
    const value = normalize(next)
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      fs.writeFileSync(temp, JSON.stringify(value, undefined, 2), { mode: 0o600 })
      restrictPermissions(temp)
      fs.renameSync(temp, this.file)
      this.value = value
      return value
    } catch (cause) {
      try { fs.rmSync(temp, { force: true }) } catch { /* best-effort cleanup */ }
      throw Object.assign(new Error('leaderboard local store write failed', { cause }), { code: 'LEADERBOARD_STORE_WRITE_FAILED' })
    }
  }

  update(mutate) {
    const draft = structuredClone(this.value)
    const next = mutate(draft)
    return this.write(next === undefined ? draft : next)
  }

  setEndpoint(endpoint) {
    return this.update(value => { value.endpoint = endpoint })
  }

  setDevice(device) {
    return this.update(value => { value.device = device })
  }

  clearDevice() {
    return this.update(value => { value.device = null })
  }

  setSession(token, user) {
    return this.update(value => {
      value.session = { token, createdAt: Date.now(), user }
      value.device = null
      value.lastError = null
    })
  }

  setUser(user) {
    return this.update(value => {
      if (value.session !== null) value.session.user = user
    })
  }

  clearSession() {
    return this.update(value => {
      value.session = null
      value.device = null
    })
  }

  setError(code, message, at = Date.now()) {
    return this.update(value => {
      value.lastError = code ? { code: String(code).slice(0, 64), message: String(message ?? '').slice(0, 300), at } : null
    })
  }

  clearUsageState() {
    return this.update(value => {
      value.session = null
      value.device = null
      value.lastError = null
    })
  }
}
