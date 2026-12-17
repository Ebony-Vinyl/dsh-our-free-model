import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { fail } from './errors.mjs'
import { preparePrivateDirectory, verifyPrivatePaths, acquireAuthorityLock } from '../auth/security.mjs'

export const localId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)
export class DiskStore {
  constructor(directory) { this.directory = path.resolve(directory) }
  async open() {
    try { await preparePrivateDirectory(this.directory) } catch { fail('UNSAFE_STORE') }
    if ((await fs.lstat(this.directory)).isSymbolicLink() || await fs.realpath(this.directory) !== this.directory) fail('UNSAFE_STORE')
    for (const name of ['jobs', 'resources', 'blobs']) {
      const directory = path.join(this.directory, name)
      await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
      if (!(await fs.lstat(directory)).isDirectory() || (await fs.lstat(directory)).isSymbolicLink()) fail('UNSAFE_STORE')
    }
    try { await verifyPrivatePaths(['jobs', 'resources', 'blobs'].map(name => path.join(this.directory, name))) } catch { fail('UNSAFE_STORE') }
    // The shared lock takes an exclusive recovery guard before inspecting a
    // stale PID. Two recoverers cannot unlink a new live owner's record.
    try { this.release = await acquireAuthorityLock(this.directory) }
    catch (error) { fail(['AUTH_LOCKED', 'AUTH_LOCK_RECOVERY_REQUIRED'].includes(error.code) ? 'STORE_LOCKED' : 'UNSAFE_STORE') }
    return this
  }
  file(group, id, suffix = '.json') {
    if (!['jobs', 'resources', 'blobs'].includes(group) || !localId(id)) fail('INVALID_ID')
    return path.join(this.directory, group, `${id}${suffix}`)
  }
  async write(group, id, value) {
    const serialized = JSON.stringify(value)
    if (Buffer.byteLength(serialized) > 4 * 1024 * 1024) fail('RECORD_TOO_LARGE')
    const target = this.file(group, id), temporary = `${target}.${randomUUID()}.tmp`
    const handle = await fs.open(temporary, 'wx', 0o600)
    try { await handle.writeFile(serialized); await handle.sync() } finally { await handle.close() }
    try { await fs.rename(temporary, target) } finally { await fs.unlink(temporary).catch(() => {}) }
  }
  async read(group, id) {
    const file = this.file(group, id), info = await fs.lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) fail('CORRUPT_STORE')
    try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail('CORRUPT_STORE') }
  }
  async ids(group) { return (await fs.readdir(path.join(this.directory, group))).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)) }
  async close() {
    if (!this.release) return
    try { await this.release(); this.release = null } catch { fail('STORE_LOCKED') }
  }
}
