import fs from 'node:fs/promises'
import path from 'node:path'
import { protectDirectory, boundary, writeAtomic, managerLock, plain } from '../../src/plugin-platform/helpers/filesystem.mjs'
import { fail, publicJson } from './contracts.mjs'

export async function openHubStore({ dataDir, protect = protectDirectory, signal } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) fail('LH_INVALID_INPUT')
  const root = await protect(path.join(dataDir, 'local-hub'), { signal })
  const release = await managerLock(root)
  let closed = false, pending = Promise.resolve()
  const areas = ['state', 'engines', 'downloads', 'jobs', 'logs', 'gallery', 'voices', 'agent-journal', 'connector-state', 'retrieval']
  // Retrieval keeps document text and chunk rows, so it needs its own budget;
  // every other area stays at the small projection used for status records.
  const budget = area => area === 'retrieval' ? 16 * 1024 * 1024 : 1024 * 1024
  try {
    for (const area of areas) {
      const directory = path.join(root, area)
      await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
      await plain(directory, { directory: true })
    }
  } catch { await release(); fail('LH_STORAGE_UNSAFE', 500) }
  function record(area, name) {
    if (closed) fail('LH_CLOSED', 503)
    if (!areas.includes(area) || typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.json$/.test(name) || name.includes('..')) fail('LH_INVALID_INPUT')
    return path.join(root, area)
  }
  return Object.freeze({
    dataDir: root,
    async read(area, name, fallback = null) {
      const directory = record(area, name)
      try {
        const file = await boundary(directory, name)
        const stat = await plain(file, { missing: true })
        if (!stat) return structuredClone(fallback)
        if (stat.size > budget(area)) fail('LH_STORAGE_UNSAFE', 500)
        return publicJson(JSON.parse(await fs.readFile(file, 'utf8')), { maxBytes: budget(area) })
      } catch (error) {
        if (error?.code?.startsWith('LH_')) throw error
        if (error instanceof SyntaxError || ['HELPER_FILE_BOUNDARY', 'HELPER_STORAGE_UNSAFE'].includes(error?.code)) fail('LH_STORAGE_UNSAFE', 500)
        fail('LH_STORAGE_FAILED', 500)
      }
    },
    write(area, name, value) {
      const directory = record(area, name)
      const dto = publicJson(value, { maxBytes: budget(area) })
      const operation = pending.then(() => writeAtomic(directory, name, dto)).catch(() => fail('LH_STORAGE_FAILED', 500))
      pending = operation.catch(() => {})
      return operation
    },
    async close() {
      if (closed) return
      closed = true
      await pending
      await release()
    },
  })
}
