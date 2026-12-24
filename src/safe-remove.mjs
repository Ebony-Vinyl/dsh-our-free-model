// Windows Node 24 can abort the whole process (0xC0000409) inside
// fs.rmSync(path, { recursive: true }) when the path contains certain
// non-ASCII characters (for example a Chinese profile or staging directory).
// Walk the tree ourselves with the non-recursive primitives, which are safe
// on those paths, and keep the synchronous contract callers already rely on.
import fs from 'node:fs'
import path from 'node:path'

function removeEntry(target) {
  let stat
  try { stat = fs.lstatSync(target) } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const name of fs.readdirSync(target)) removeEntry(path.join(target, name))
    fs.rmdirSync(target)
    return
  }
  fs.unlinkSync(target)
}

/**
 * Synchronous recursive removal that avoids Node's crashing rmSync path.
 * Mirrors rmSync(path, { recursive: true, force: true }) for regular files,
 * directories and symlinks: missing targets are ignored, and links are
 * unlinked without following them.
 */
export function removeSync(target, { recursive = false, force = false } = {}) {
  if (typeof target !== 'string' || target.length === 0) throw new TypeError('removeSync requires a non-empty path')
  let stat
  try { stat = fs.lstatSync(target) } catch (error) {
    if (force && error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isDirectory() && !stat.isSymbolicLink() && !recursive) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, rmdir '${target}'`), { code: 'EISDIR' })
  }
  try {
    removeEntry(target)
  } catch (error) {
    if (force && error?.code === 'ENOENT') return
    throw error
  }
}
