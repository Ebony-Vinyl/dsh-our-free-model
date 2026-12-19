// Simulate restarting the host after the historical installer replaced its
// own package. Reloading only updater.js with a query string would retain
// the old upgrade-files.js in Node's ESM cache (notably on 3.1.1 -> 3.1.2).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const { pkgDir, dataDir, verifyKey, later, pointer, files } = JSON.parse(fs.readFileSync(0, 'utf8'))
const next = new Map(files)
const current = await import(pathToFileURL(path.join(pkgDir, 'src/updater.js')).href)
const successor = new current.PluginUpdater({ pkgDir, dataDir, settings: () => ({}), manifestPublicKey: verifyKey,
  fetchImpl: async raw => {
    const pathname = new URL(raw).pathname
    if (pathname.endsWith('/channels/stable.json')) return Response.json(pointer)
    const file = pathname.split(pointer.commit + '/')[1]
    if (file === 'feed/manifest.json') return Response.json(later)
    assert.ok(next.has(file))
    return new Response(next.get(file))
  } })
assert.equal((await successor.check()).latest, later.version)
await successor.apply({ activate: async (_result, url) => {
  const entry = await import(url ?? pathToFileURL(path.join(pkgDir, 'index.js')).href)
  await entry.apply()
  return { ok: true, version: entry.version }
} })
assert.equal(successor.currentVersion(), later.version)
