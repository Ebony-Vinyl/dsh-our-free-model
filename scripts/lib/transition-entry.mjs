// Input template for the first stable release only. This file becomes the
// legacy index.js; the signer appends the pinned file table and bounded chunks.
// Only the old wire format changes. Expansion yields the tagged tree exactly.
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import * as transaction from './src/upgrade-files.js'

async function expand({ files, chunks }) {
  const root = fs.realpathSync(fileURLToPath(new URL('./', import.meta.url)))
  const release = transaction.acquireUpgradeGuard?.(root, root)
  let stage
  try {
    const packed = chunks.map(chunk => {
      const file = path.join(root, chunk.path)
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.size !== chunk.size) throw new Error('invalid transition chunk')
      const data = fs.readFileSync(file)
      if (crypto.createHash('sha256').update(data).digest('hex') !== chunk.sha256) {
        throw new Error('transition chunk hash mismatch')
      }
      return data
    })
    const total = files.reduce((sum, file) => sum + file.size, 0)
    const bytes = gunzipSync(Buffer.concat(packed), { maxOutputLength: total })
    if (bytes.length !== total) throw new Error('incomplete transition payload')
    stage = fs.mkdtempSync(path.join(root, '.ofm-transition-'))
    let offset = 0
    for (const file of files) {
      // Paths come from the signed table, never from the compressed bytes.
      if (/[\\:]/.test(file.path) || file.path.split('/').some(p => !p || p === '.' || p === '..')) {
        throw new Error('invalid transition path')
      }
      const dest = path.join(stage, file.path)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, bytes.subarray(offset, offset + file.size), { flag: 'wx' })
      offset += file.size
    }
    transaction.verifyInstalled(stage, { files })
    // Keep this entry and chunks until the last rename. A retry can repeat
    // expansion from the locally verified bytes without contacting main.
    const paths = files.map(f => f.path).filter(name => name !== 'index.js')
    await transaction.installStaged(stage, root, [...paths, 'index.js'])
    transaction.verifyInstalled(root, { files })
    for (const chunk of chunks) {
      try { fs.unlinkSync(path.join(root, chunk.path)) } catch { /* inert, never imported */ }
    }
  } finally {
    try { if (stage) fs.rmSync(stage, { recursive: true, force: true }) }
    finally { release?.() }
  }
  const entry = pathToFileURL(path.join(root, 'index.js'))
  entry.searchParams.set('ofm-transition', files.find(f => f.path === 'index.js').sha256)
  return import(entry.href)
}

export const { name, version, inject, apply, ANNOUNCEMENT_VERSION, loadChannelPack,
  createApiRoutes, createPushHub, fromOpenAiMessages, buildStats } = await expand(/* RELEASE_TABLE */)
