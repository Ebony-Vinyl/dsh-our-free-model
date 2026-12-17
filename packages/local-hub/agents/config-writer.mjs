import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { restrictPermissions } from '../../../src/open-external.js'
import { protectDirectory, plain, managerLock, writeAtomic } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { atPath, parseConfig, editConfig, configError } from './formats.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const fail = code => { throw configError(code) }
const MAX_CONFIG = 1024 * 1024
const equal = (a, b) => a === undefined || b === undefined ? a === b : isDeepStrictEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)))
const blockBegin = '<!-- OFM LOCAL HUB:BEGIN -->', blockEnd = '<!-- OFM LOCAL HUB:END -->'
const credentialFile = /^(?:\.env(?:\..*)?|auth\.json|credentials?(?:\..*)?|secrets?(?:\..*)?|.*\.(?:pem|key)|\.npmrc|\.git-credentials)$/i
const unsafeKey = /^(?:approval_policy|approvalPolicy|sandbox_mode|sandboxMode|permissions|autoApprove|allowedTools|trust|trusted|api_key|apiKey|token|password|secret|authorization|headers)$/i

function authorizedOperation(op, current, priorOwned = false) {
  if (!Array.isArray(op.path) || !op.path.length || op.path.some(key => typeof key !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(key) || unsafeKey.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key))) fail('CONFIG_FORBIDDEN_KEY')
  const keys = op.path, ownedMcp = ['mcpServers', 'mcp_servers'].includes(keys[0]) && keys.length === 2 && ['ofm-mouth', 'ofm-eyes'].includes(keys[1])
  const provider = keys[0] === 'model_providers' && keys.length === 2 && keys[1] === 'ofm_local_hub'
  const baseUrl = keys.length === 2 && keys[0] === 'env' && keys[1] === 'ANTHROPIC_BASE_URL'
  const selection = keys.length === 1 && keys[0] === 'model_provider'
  const hook = keys.length === 2 && keys[0] === 'hooks' && ['Stop', 'Notification'].includes(keys[1]) && op.kind === 'append'
  const notify = keys.length === 1 && keys[0] === 'notify'
  if (!ownedMcp && !provider && !baseUrl && !selection && !hook && !notify) fail('CONFIG_FORBIDDEN_KEY')
  const validate = (value, depth = 0) => {
    if (depth > 10) fail('CONFIG_INVALID_PATCH')
    if (Array.isArray(value)) { for (const item of value) validate(item, depth + 1) }
    else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) { if (unsafeKey.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) fail('CONFIG_FORBIDDEN_KEY'); validate(item, depth + 1) }
    } else if (!['string', 'number', 'boolean'].includes(typeof value) && value !== null) fail('CONFIG_INVALID_PATCH')
  }
  validate(op.value)
  if (ownedMcp) {
    if (!op.value || typeof op.value !== 'object' || Array.isArray(op.value) || Object.keys(op.value).some(key => !['type', 'command', 'args', 'url', 'httpUrl'].includes(key))) fail('CONFIG_INVALID_PATCH')
    if (typeof op.value.command !== 'string' || !path.isAbsolute(op.value.command) || !Array.isArray(op.value.args) || op.value.args.some(item => typeof item !== 'string' || /[\0\r\n]/.test(item))) fail('CONFIG_INVALID_PATCH')
  }
  if (provider && (Object.keys(op.value ?? {}).some(key => !['name', 'base_url', 'wire_api'].includes(key)) || op.value.wire_api !== 'responses')) fail('CONFIG_INVALID_PATCH')
  if (provider || baseUrl) {
    let target; try { target = new URL(provider ? op.value.base_url : op.value) } catch { fail('CONFIG_INVALID_PATCH') }
    if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(target.hostname) || target.username || target.password || target.search || target.hash) fail('CONFIG_INVALID_PATCH')
  }
  if (selection && op.value !== 'ofm_local_hub') fail('CONFIG_INVALID_PATCH')
  if (notify && (!Array.isArray(op.value) || op.value.length < 2 || op.value.some(item => typeof item !== 'string' || /[\0\r\n]/.test(item)) || !path.isAbsolute(op.value[0]))) fail('CONFIG_INVALID_PATCH')
  if (hook && (!op.value || typeof op.value !== 'object' || Object.keys(op.value).some(key => key !== 'hooks') || !Array.isArray(op.value.hooks) || op.value.hooks.some(item => item.type !== 'command' || typeof item.command !== 'string' || !/^.*ofm.*$/i.test(item.command)))) fail('CONFIG_INVALID_PATCH')
  if (current.exists && ownedMcp && !priorOwned) fail('CONFIG_OWNERSHIP_CONFLICT')
  if (current.exists && op.kind !== 'append' && !priorOwned && !(op.allowOriginal && !ownedMcp) && !equal(current.value, op.value)) fail('CONFIG_OWNERSHIP_CONFLICT')
}

function markdownBlock(text) {
  const start = text.indexOf(blockBegin), end = text.indexOf(blockEnd)
  if ((start < 0) !== (end < 0) || (start >= 0 && (end < start || text.indexOf(blockBegin, start + 1) >= 0 || text.indexOf(blockEnd, end + 1) >= 0))) fail('CONFIG_MALFORMED')
  return start < 0 ? null : { start, end: end + blockEnd.length, value: text.slice(start, end + blockEnd.length) }
}

export async function createConfigWriter({ journalDir, allowedRoots, allowedPaths } = {}) {
  if (!path.isAbsolute(journalDir ?? '') || !Array.isArray(allowedRoots) || !allowedRoots.length) fail('CONFIG_AUTHORIZATION_REQUIRED')
  const roots = allowedRoots.map(root => path.resolve(root))
  const grants = allowedPaths ? new Set(allowedPaths.map(file => path.resolve(file))) : null
  const directory = await protectDirectory(journalDir)
  const backups = await protectDirectory(path.join(directory, 'originals'))
  const snapshots = new WeakSet(), plans = new WeakSet()
  const verifiedOwnership = new WeakMap()

  async function targetPath(file, createParents = false) {
    if (typeof file !== 'string' || !path.isAbsolute(file) || /[\0\r\n]/.test(file) || /^(?:\\\\|\/\/|\\\?\\)/.test(file)) fail('CONFIG_UNSAFE_PATH')
    const target = path.resolve(file)
    if (grants && !grants.has(target)) fail('CONFIG_AUTHORIZATION_REQUIRED')
    if (credentialFile.test(path.basename(target)) || path.relative(path.parse(target).root, target).split(/[\\/]/).some(part => part.includes(':') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) fail('CONFIG_UNSAFE_PATH')
    const root = roots.find(candidate => { const rel = path.relative(candidate, target); return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) })
    if (!root) fail('CONFIG_UNSAFE_PATH')
    // Check all existing ancestors, including those above the authorized root.
    let cursor = path.parse(target).root
    for (const piece of path.relative(cursor, path.dirname(target)).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, piece)
      let info
      try { info = await fs.lstat(cursor) } catch (error) {
        if (error.code !== 'ENOENT') fail('CONFIG_UNSAFE_PATH')
        if (createParents && (cursor === root || cursor.startsWith(root + path.sep))) { await fs.mkdir(cursor, { mode: 0o700 }); restrictPermissions(cursor, true); info = await fs.lstat(cursor) }
        else if (!createParents) continue
        else fail('CONFIG_UNSAFE_PATH')
      }
      if (info.isSymbolicLink() || !info.isDirectory()) fail('CONFIG_UNSAFE_PATH')
    }
    const info = await fs.lstat(target).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
    if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || !(info.mode & 0o200))) fail('CONFIG_UNSAFE_PATH')
    return target
  }
  async function read(file, format) {
    const checked = await targetPath(file), info = await fs.lstat(checked).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
    if (info && info.size > MAX_CONFIG) fail('CONFIG_TOO_LARGE')
    let bytes = Buffer.alloc(0)
    if (info) {
      const handle = await fs.open(checked, 'r')
      try { const opened = await handle.stat(); if (opened.ino !== info.ino || opened.dev !== info.dev || opened.nlink !== 1 || opened.size > MAX_CONFIG) fail('CONFIG_CAS_CONFLICT'); bytes = await handle.readFile() } finally { await handle.close() }
    }
    if (bytes.length > MAX_CONFIG) fail('CONFIG_TOO_LARGE')
    let text; try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { fail('CONFIG_MALFORMED') }
    // TextDecoder consumes BOM; retain it to restore bytes exactly.
    if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) text = '\uFEFF' + text
    const parsed = parseConfig(info ? text : ['json', 'jsonc'].includes(format) ? '{}' : '', format)
    const result = { path: checked, format, exists: Boolean(info), bytes, hash: hash(bytes), parsed, text, identity: info ? { ino: info.ino, dev: info.dev } : null }
    const owned = []
    for (const name of await fs.readdir(directory)) if (/^[a-f0-9-]{36}\.json$/.test(name)) {
      const journalFile = path.join(directory, name); await plain(journalFile)
      const journal = JSON.parse(await fs.readFile(journalFile, 'utf8'))
      if (journal.state !== 'applied') continue
      for (const target of journal.targets ?? []) if (target.path === checked) for (const record of target.records ?? []) {
        if (record.path && equal(atPath(parsed, record.path).value, record.after)) owned.push(record.path)
        if (format === 'markdown' && record.kind === 'instruction' && markdownBlock(text)?.value === record.after) owned.push(['instruction'])
      }
    }
    verifiedOwnership.set(result, owned)
    snapshots.add(result); return result
  }
  async function cas(snapshot) {
    const current = await read(snapshot.path, snapshot.format)
    if (snapshot.exists !== current.exists || snapshot.hash !== current.hash || (snapshot.identity && !isDeepStrictEqual(snapshot.identity, current.identity))) fail('CONFIG_CAS_CONFLICT')
  }
  function prepare(snapshot, operations) {
    if (!snapshots.has(snapshot) || !Array.isArray(operations) || operations.length > 24) fail('CONFIG_INVALID_PATCH')
    let text = snapshot.exists ? snapshot.text : ['json', 'jsonc'].includes(snapshot.format) ? '{}' : ''
    const records = []
    if (snapshot.format === 'markdown') {
      if (operations.length !== 1 || operations[0].kind !== 'instruction' || typeof operations[0].text !== 'string' || operations[0].text.length > 4000 || /<!--|\0/.test(operations[0].text)) fail('CONFIG_INVALID_PATCH')
      const prior = markdownBlock(text), nl = text.includes('\r\n') ? '\r\n' : '\n'
      if (prior && !verifiedOwnership.get(snapshot)?.some(keys => equal(keys, ['instruction']))) fail('CONFIG_OWNERSHIP_CONFLICT')
      const nextBlock = `${blockBegin}${nl}${operations[0].text}${nl}${blockEnd}`
      const prefix = prior ? '' : text && !text.endsWith('\n') ? nl + nl : text ? nl : ''
      records.push({ kind: 'instruction', before: prior?.value ?? null, after: nextBlock, prefix })
      text = prior ? text.slice(0, prior.start) + nextBlock + text.slice(prior.end) : text + prefix + nextBlock
    } else {
      const seen = new Set()
      for (const op of operations) {
        const pointer = JSON.stringify(op.path); if (seen.has(pointer)) fail('CONFIG_INVALID_PATCH'); seen.add(pointer)
        const before = atPath(parseConfig(text, snapshot.format), op.path)
        const priorOwned = verifiedOwnership.get(snapshot)?.some(keys => equal(keys, op.path))
        // A caller flag cannot claim an existing third-party MCP id; the private
        // journal must prove its exact current value belongs to this writer.
        authorizedOperation(op, before, priorOwned)
        if (before.exists && op.kind === 'append' && !Array.isArray(before.value)) fail('CONFIG_SCHEMA_CONFLICT')
        const value = op.kind === 'append' ? [...(before.exists ? before.value : []), ...((before.exists ? before.value : []).some(item => equal(item, op.value)) ? [] : [op.value])] : op.value
        if (!before.exists || !equal(before.value, value)) text = editConfig(text, snapshot.format, op.path, value)
        records.push({ path: [...op.path], kind: op.kind ?? 'key', before, after: structuredClone(value), owned: op.kind === 'append' ? structuredClone(op.value) : null })
      }
    }
    const bytes = Buffer.from(text), plan = { snapshot, bytes, hash: hash(bytes), records, changed: !bytes.equals(snapshot.bytes),
      diff: records.map(row => ({ key: row.kind === 'instruction' ? 'OFM instruction block' : '/' + row.path.join('/'), action: snapshot.bytes.equals(bytes) ? 'unchanged' : row.before?.exists || row.before ? 'merge' : 'add' })) }
    plans.add(plan); return plan
  }
  async function atomic(file, bytes, check, signal) {
    await targetPath(file, true)
    const temp = path.join(path.dirname(file), `.ofm-${randomUUID()}.tmp`); let handle
    try {
      handle = await fs.open(temp, 'wx', 0o600); restrictPermissions(temp)
      await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null
      signal?.throwIfAborted(); await check(); signal?.throwIfAborted(); await fs.rename(temp, file)
      if (process.platform !== 'win32') { const dir = await fs.open(path.dirname(file), 'r'); try { await dir.sync() } finally { await dir.close() } }
    } finally { await handle?.close().catch(() => {}); await fs.unlink(temp).catch(() => {}) }
  }
  async function original(snapshot) {
    const name = hash(snapshot.path) + '.json', file = path.join(backups, name)
    if (await plain(file, { missing: true })) return
    await writeAtomic(backups, name, { schemaVersion: 1, path: snapshot.path, exists: snapshot.exists, hash: snapshot.hash, bytes: snapshot.bytes.toString('base64') })
  }
  async function commit(input, { signal } = {}) {
    if (!Array.isArray(input) || !input.length || input.some(plan => !plans.has(plan)) || new Set(input.map(plan => plan.snapshot.path)).size !== input.length) fail('CONFIG_INVALID_PATCH')
    const release = await managerLock(directory), id = randomUUID(), name = `${id}.json`
    const changed = input.filter(plan => plan.changed), applied = []
    const journal = { schemaVersion: 1, id, state: 'intent', targets: changed.map(plan => ({ path: plan.snapshot.path, format: plan.snapshot.format, before: plan.snapshot.bytes.toString('base64'), existed: plan.snapshot.exists, beforeHash: plan.snapshot.hash, afterHash: plan.hash, records: plan.records, phase: 'pending' })) }
    try {
      for (const plan of changed) { await cas(plan.snapshot); await original(plan.snapshot) }
      signal?.throwIfAborted(); await writeAtomic(directory, name, journal)
      for (const [index, plan] of changed.entries()) {
        await atomic(plan.snapshot.path, plan.bytes, () => cas(plan.snapshot), signal); applied.push(index)
        const checked = await read(plan.snapshot.path, plan.snapshot.format)
        if (checked.hash !== plan.hash || !isDeepStrictEqual(checked.parsed, parseConfig(plan.bytes.toString('utf8'), plan.snapshot.format))) fail('CONFIG_VERIFY_FAILED')
        journal.targets[index].phase = 'written'; await writeAtomic(directory, name, journal)
      }
      journal.state = 'applied'; await writeAtomic(directory, name, journal)
      return { id, state: changed.length ? 'pending-restart' : 'unchanged', changed: changed.length }
    } catch (error) {
      let failed = false
      for (const index of applied.reverse()) {
        const plan = changed[index], current = await read(plan.snapshot.path, plan.snapshot.format).catch(() => null)
        if (!current || current.hash !== plan.hash) { failed = true; continue }
        try {
          if (plan.snapshot.exists) await atomic(plan.snapshot.path, plan.snapshot.bytes, () => cas(current))
          else { await cas(current); await fs.unlink(current.path) }
          journal.targets[index].phase = 'restored'
        } catch { failed = true }
      }
      journal.state = failed ? 'recovery-required' : 'rolled-back'; await writeAtomic(directory, name, journal).catch(() => {})
      if (failed) fail('CONFIG_RECOVERY_REQUIRED')
      throw error
    } finally { await release() }
  }
  async function rollback(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) fail('CONFIG_INVALID_PATCH')
    const release = await managerLock(directory)
    try {
      const file = path.join(directory, `${id}.json`); await plain(file)
      const journal = JSON.parse(await fs.readFile(file, 'utf8'))
      if (journal.id !== id || journal.schemaVersion !== 1 || !Array.isArray(journal.targets) || journal.targets.length > 16) fail('CONFIG_RECOVERY_REQUIRED')
      if (journal.state === 'rolled-back') return { id, state: 'rolled-back' }
      const prepared = []
      for (const target of journal.targets) {
        const snapshot = await read(target.path, target.format), originalBytes = Buffer.from(target.before, 'base64')
        if (hash(originalBytes) !== target.beforeHash) fail('CONFIG_RECOVERY_REQUIRED')
        if (snapshot.hash === target.beforeHash && snapshot.exists === target.existed) continue
        if (snapshot.hash === target.afterHash) { prepared.push({ snapshot, bytes: originalBytes, remove: !target.existed }); continue }
        let text = snapshot.text
        if (target.format === 'markdown') {
          const current = markdownBlock(text), owned = target.records[0]
          if (!current || current.value !== owned.after) fail('CONFIG_OWNERSHIP_CONFLICT')
          let start = current.start
          if (!owned.before && owned.prefix && text.slice(start - owned.prefix.length, start) === owned.prefix) start -= owned.prefix.length
          text = text.slice(0, start) + (owned.before ?? '') + text.slice(current.end)
        } else for (const record of [...target.records].reverse()) {
          const current = atPath(parseConfig(text, target.format), record.path)
          if (record.kind === 'append') {
            if (!current.exists || !Array.isArray(current.value) || !current.value.some(item => equal(item, record.owned))) fail('CONFIG_OWNERSHIP_CONFLICT')
            const next = current.value.filter(item => !equal(item, record.owned))
            text = editConfig(text, target.format, record.path, next, !record.before.exists && !next.length)
          } else {
            if (!current.exists || !equal(current.value, record.after)) fail('CONFIG_OWNERSHIP_CONFLICT')
            text = editConfig(text, target.format, record.path, record.before.value, !record.before.exists)
          }
        }
        prepared.push({ snapshot, bytes: Buffer.from(text), remove: false })
      }
      // Preflight every target before changing any; each replacement still CASes.
      for (const row of prepared) await cas(row.snapshot)
      journal.state = 'rolling-back'; await writeAtomic(directory, `${id}.json`, journal)
      for (const row of prepared.reverse()) {
        if (row.remove) { await cas(row.snapshot); await fs.unlink(row.snapshot.path) }
        else { await atomic(row.snapshot.path, row.bytes, () => cas(row.snapshot)); const checked = await read(row.snapshot.path, row.snapshot.format); if (checked.hash !== hash(row.bytes)) fail('CONFIG_VERIFY_FAILED') }
      }
      journal.state = 'rolled-back'; await writeAtomic(directory, `${id}.json`, journal)
      return { id, state: 'rolled-back' }
    } finally { await release() }
  }
  async function recoveries() {
    const rows = []
    for (const name of await fs.readdir(directory)) if (/^[a-f0-9-]{36}\.json$/.test(name)) {
      const file = path.join(directory, name); await plain(file)
      const journal = JSON.parse(await fs.readFile(file, 'utf8'))
      if (['intent', 'rolling-back', 'recovery-required'].includes(journal.state)) rows.push({ id: journal.id, state: 'recovery-required' })
    }
    return rows
  }
  return Object.freeze({ snapshot: read, prepare, preview: plan => { if (!plans.has(plan)) fail('CONFIG_INVALID_PATCH'); return { changed: plan.changed, diff: structuredClone(plan.diff) } }, commit, rollback, recoveries })
}
