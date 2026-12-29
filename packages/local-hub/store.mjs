import fs from 'node:fs/promises'
import path from 'node:path'
import { protectDirectory, boundary, writeAtomic, managerLock, plain } from '../../src/plugin-platform/helpers/filesystem.mjs'
import { LocalHubError, fail, privateJson, publicJson } from './contracts.mjs'

export async function openHubStore({ dataDir, protect = protectDirectory, signal } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) fail('LH_INVALID_INPUT')
  const root = await protect(path.join(dataDir, 'local-hub'), { signal })
  signal?.throwIfAborted()
  const release = await managerLock(root)
  let closed = false, pending = Promise.resolve()
  const areas = ['state', 'engines', 'downloads', 'jobs', 'logs', 'gallery', 'voices', 'agent-journal', 'connector-state', 'retrieval', 'workflows', 'memory', 'code-review']
  // Retrieval keeps document text and chunk rows, so it needs its own budget;
  // memory and workflows are private content stores rather than public DTO
  // projections, so they get their own budgets too.
  // Agent rollback snapshots contain private library content, including
  // Windows executable paths. Keep other state files on the public contract.
  const agentHistory = (area, name) => area === 'state' && name === 'agents.json'
  const budget = (area, name) => agentHistory(area, name) || area === 'retrieval' ? 16 * 1024 * 1024
    : area === 'memory' ? 16 * 1024 * 1024
      : area === 'workflows' || area === 'code-review' ? 8 * 1024 * 1024
        : 1024 * 1024
  const privateRecord = (area, name) => agentHistory(area, name) || area === 'workflows' || area === 'memory' || area === 'code-review'
  // The private content areas store user documents, prompts, diffs and code
  // that may legitimately mention local paths or URLs. They share the bounded
  // privateJson contract used by privileged module responses.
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
        if (stat.size > budget(area, name)) fail('LH_STORAGE_UNSAFE', 500)
        const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
        return privateRecord(area, name) ? privateJson(parsed, { maxBytes: budget(area, name) }) : publicJson(parsed, { maxBytes: budget(area, name) })
      } catch (error) {
        if (error?.code?.startsWith('LH_')) throw error
        if (error instanceof SyntaxError || ['HELPER_FILE_BOUNDARY', 'HELPER_STORAGE_UNSAFE'].includes(error?.code)) fail('LH_STORAGE_UNSAFE', 500)
        fail('LH_STORAGE_FAILED', 500)
      }
    },
    write(area, name, value) {
      const directory = record(area, name)
      const dto = privateRecord(area, name) ? privateJson(value, { maxBytes: budget(area, name) }) : publicJson(value, { maxBytes: budget(area, name) })
      const operation = pending.then(() => writeAtomic(directory, name, dto)).catch(() => fail('LH_STORAGE_FAILED', 500))
      pending = operation.catch(() => {})
      return operation
    },
    async list(area) {
      if (closed) fail('LH_CLOSED', 503)
      if (!areas.includes(area)) fail('LH_INVALID_INPUT')
      await pending
      const directory = path.join(root, area)
      await plain(directory, { directory: true })
      return (await fs.readdir(directory))
        .filter(name => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.json$/.test(name) && !name.includes('..'))
        .sort()
    },
    remove(area, name) {
      const directory = record(area, name)
      const operation = pending.then(async () => {
        if (closed) fail('LH_CLOSED', 503)
        const file = await boundary(directory, name)
        const stat = await plain(file, { missing: true })
        if (!stat) return false
        try {
          await fs.unlink(file)
          return true
        } catch (error) {
          if (error?.code === 'ENOENT') return false
          throw error
        }
      }).catch(error => {
        if (error instanceof LocalHubError) throw error
        fail('LH_STORAGE_FAILED', 500)
      })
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
