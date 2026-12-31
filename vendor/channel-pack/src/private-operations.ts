import { createHash, randomUUID } from 'node:crypto'
import { realpathSync, linkSync, closeSync, constants, fstatSync, openSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'

const roots = new WeakMap<object, string>()
export function configurePrivateOperations(owner: object, root?: string): void {
  if (root) roots.set(owner, root)
}

function directory(owner?: object): string {
  const root = (owner && roots.get(owner)) ?? process.env.DSH_CHANNEL_PACK_STATE_DIR ?? process.env.DSH_HOME
  if (!root || !isAbsolute(root) || resolve(root) === parse(root).root) throw new Error('渠道私有目录不可用')
  const normalized = resolve(root)
  const canonical = process.platform === 'darwin' && /^\/(var|tmp)\//.test(normalized)
    ? join(realpathSync('/' + normalized.split('/')[1]), ...normalized.split('/').slice(2)) : normalized
  const dir = join(canonical, 'channel-pack', 'operations')
  let parent = parse(dir).root
  for (const name of dir.slice(parent.length).split(sep)) {
    parent = join(parent, name)
    try { mkdirSync(parent, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const stat = lstatSync(parent)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('渠道目录不安全')
    if (parent === dir && process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) throw new Error('渠道权限异常')
  }
  return dir
}

const digest = (key: string) => createHash('sha256').update(key).digest('hex')
function readPrivate(file: string, links = 1) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 512 || stat.nlink !== links) throw new Error('状态文件异常')
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally { closeSync(fd) }
}

export async function protectedRefresh<T>(ref: string, run: (markConsumed: () => void) => Promise<T>, owner?: object): Promise<T> {
  if (!ref) throw new Error('续期标识为空')
  const file = join(directory(owner), digest(ref) + '.lock')
  const uncertain = file + '.uncertain'
  const id = randomUUID()
  const record = { id, pid: process.pid, createdAt: Date.now() }
  const blocked = () => lstatSync(uncertain, { throwIfNoEntry: false })
  if (blocked()) throw new Error('上次续期结果未知，请重新登录')
  const tmp = file + '.' + id
  try {
    writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    try { linkSync(tmp, file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('续期锁不可用')
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.nlink > 2) throw new Error('续期锁异常')
      let old
      try { old = readPrivate(file, stat.nlink) } catch { /* 未写完的记录按时间保护。 */ }
      if (Number.isSafeInteger(old?.pid) && old.pid > 0) {
        let exited = false
        try { process.kill(old.pid, 0) } catch (e) { exited = (e as NodeJS.ErrnoException).code === 'ESRCH' }
        if (!exited) throw new Error('续期锁不可用，请稍后重试')
      } else if (Date.now() - stat.mtimeMs <= 900000) {
        throw new Error('续期锁不可用，请稍后重试')
      }
      if (stat.nlink === 2) {
        if (typeof old?.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(old.id)) throw new Error('续期锁异常')
        const orphan = file + '.' + old.id
        const peer = lstatSync(orphan)
        if (!peer.isFile() || peer.ino !== stat.ino || peer.dev !== stat.dev) throw new Error('续期锁异常')
        unlinkSync(orphan)
      }
      // One contender takes ownership of recovery. A crashed request may have spent this token.
      try { linkSync(file, uncertain) } catch { throw new Error('续期锁恢复中') }
      const claimed = lstatSync(uncertain)
      if (claimed.ino === stat.ino && claimed.dev === stat.dev) unlinkSync(file)
      throw new Error('上次续期结果未知，请重新登录')
    }
  } finally { unlinkSync(tmp) }
  try {
    if (blocked()) throw new Error('续期结果未知，请重新登录')
    return await run(() => writeFileSync(uncertain, JSON.stringify(record), { flag: 'wx', mode: 0o600 }))
  } finally {
    if (lstatSync(file, { throwIfNoEntry: false }) && readPrivate(file).id === id) unlinkSync(file)
  }
}

type Account = { user_id?: string; zcode_jwt: string }
const keyOf = (account: Account) => digest(account.user_id || account.zcode_jwt) + '.pause'
const caches = new Map<string, Map<string, number>>()
function cache(dir: string) {
  if (!caches.has(dir)) caches.set(dir, new Map())
  return caches.get(dir)!
}
export function pauseStart(account: Account, now = Date.now(), owner?: object): void {
  const dir = directory(owner)
  const local = cache(dir)
  const key = keyOf(account)
  const until = now + 86400000
  local.set(key, until)
  const dest = join(dir, key)
  const previous = lstatSync(dest, { throwIfNoEntry: false })
  if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new Error('暂停记录异常')
  const tmp = dest + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify({ until }), { flag: 'wx', mode: 0o600 })
    renameSync(tmp, dest)
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp)
  }
  local.delete(key)
}

export function clearStart(account: Account, owner?: object): void {
  const dir = directory(owner)
  const key = keyOf(account)
  cache(dir).delete(key)
  for (const file of readdirSync(dir)) {
    if (file === key || file.startsWith(key + '.corrupt-')) unlinkSync(join(dir, file))
  }
}

export function startDelay(account?: Account, now = Date.now(), owner?: object): number {
  if (!roots.get(owner!) && !process.env.DSH_CHANNEL_PACK_STATE_DIR && !process.env.DSH_HOME) return 0
  const dir = directory(owner)
  const local = cache(dir)
  const target = account && keyOf(account)
  let delay = 0
  for (const key of new Set([...local.keys(), ...readdirSync(dir)])) {
    const match = /^([a-f0-9]{64}\.pause)(?:\.corrupt-(\d+))?$/.exec(key)
    if (!match || (target && match[1] !== target)) continue
    const file = join(dir, key)
    let until = local.get(key) ?? 0
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (match[2]) until = Number(match[2]) + 86400000
    else if (stat) {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('暂停记录异常')
      try {
        until = readPrivate(file).until
        if (!Number.isSafeInteger(until) || until > stat.mtimeMs + 86401000) throw new Error('暂停时间异常')
      } catch {
        const since = Math.floor(Math.min(now, stat.mtimeMs))
        try { renameSync(file, file + '.corrupt-' + since) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        until = since + 86400000
      }
      local.delete(key)
    }
    delay = Math.max(delay, until - now)
  }
  return delay
}
