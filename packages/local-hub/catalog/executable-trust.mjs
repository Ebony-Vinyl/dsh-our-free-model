import path from 'node:path'
import { boundary, hashFile, plain } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { safeAbsolute } from '../../../src/plugin-platform/sources/security.mjs'

/** Used by B0's host process port. An archive digest never authorizes an exe. */
export function createExecutableTrustVerifier({ dataDir, catalog } = {}) {
  return async function verifyExecutable({ path: candidate, sha256, size } = {}) {
    try {
      if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size)) return false
      const root = safeAbsolute(dataDir), target = safeAbsolute(candidate)
      const relative = path.relative(root, target).split(path.sep).join('/')
      if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) return false
      await plain(root, { directory: true }); await boundary(root, relative)
      for (const entry of await catalog.list({ kind: 'engine' })) {
        if (!await catalog.isTrusted(entry.id) || !entry.executables?.length) continue
        // Installation layout is fixed and never derives executable authority from a filename.
        for (const file of entry.executables) {
          if (file.reviewed !== true) continue
          const expected = `engines/${entry.id}/versions/${entry.release ?? entry.version}/${file.path}`
          if (relative !== expected || file.size !== size || file.sha256 !== sha256) continue
          const actual = await hashFile(target, { executable: true })
          return actual.sha256 === sha256 && actual.size === size
        }
      }
      return false
    } catch { return false }
  }
}
