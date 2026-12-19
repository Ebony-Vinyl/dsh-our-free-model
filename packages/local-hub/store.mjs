import fs from 'node:fs/promises'
import path from 'node:path'
import { protectDirectory, boundary, writeAtomic, managerLock, plain } from '../../src/plugin-platform/helpers/filesystem.mjs'
import { fail, publicJson } from './contracts.mjs'

export async function openHubStore({ dataDir, protect = protectDirectory } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) fail('LH_INVALID_INPUT')
  const root = await protect(path.join(dataDir, 'local-hub'))
  const release = await managerLock(root)
  let closed = false, pending = Promise.resolve()
  const areas = ['state', 'engines', 'downloads', 'jobs', 'logs', 'gallery', 'voices', 'agent-journal', 'connector-state', 'retrieval', 'workflows', 'memory', 'code-review']
  // Retrieval keeps document text and chunk rows, so it needs its own budget;
  // memory and workflows are private content stores rather than public DTO
  // projections, so they get their own budgets too.
  const budget = area => area === 'retrieval' ? 16 * 1024 * 1024
    : area === 'memory' ? 16 * 1024 * 1024
      : area === 'workflows' || area === 'code-review' ? 8 * 1024 * 1024
        : 1024 * 1024
  const privateArea = area => area === 'workflows' || area === 'memory' || area === 'code-review'
  // The private content areas store user documents, prompts, diffs and code
  // that may legitimately mention local paths or URLs. They still get a strict
  // JSON/depth/size guard, while the publicJson fence stays on all HTTP DTOs.
  function privateJson(value, maxBytes) {
    let nodes = 0
    const inspect = (item, depth = 0) => {
      if (++nodes > 200000 || depth > 48) fail('LH_PUBLIC_DATA_UNSAFE', 500)
      if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) return
      if (typeof item === 'string') { if (item.length > 4 * 1024 * 1024) fail('LH_PUBLIC_DATA_UNSAFE', 500); return }
      if (Array.isArray(item)) { for (const child of item) inspect(child, depth + 1); return }
      if (!item || typeof item !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(item))) fail('LH_PUBLIC_DATA_UNSAFE', 500)
      for (const [key, child] of Object.entries(item)) {
        if (['__proto__', 'prototype', 'constructor'].includes(key) || key.length > 200) fail('LH_PUBLIC_DATA_UNSAFE', 500)
        inspect(child, depth + 1)
      }
    }
    inspect(value)
    const encoded = JSON.stringify(value)
    if (Buffer.byteLength(encoded) > maxBytes) fail('LH_PUBLIC_DATA_UNSAFE', 500)
    return JSON.parse(encoded)
  }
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
        const parsed = JSON.parse(await fs.readFile(file, 'utf8'))
        return privateArea(area) ? privateJson(parsed, budget(area)) : publicJson(parsed, { maxBytes: budget(area) })
      } catch (error) { if (error?.code?.startsWith('LH_')) throw error; fail('LH_STORAGE_FAILED', 500) }
    },
    write(area, name, value) {
      const directory = record(area, name)
      const dto = privateArea(area) ? privateJson(value, budget(area)) : publicJson(value, { maxBytes: budget(area) })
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
