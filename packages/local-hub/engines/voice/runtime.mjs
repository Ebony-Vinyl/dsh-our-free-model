import path from 'node:path'
import * as fs from 'node:fs/promises'
import { boundary, contained, hashFile, plain, removeOwned, writeAtomic } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { aborted, fail, isDigest } from '../../voice/validation.mjs'

// Only explicit runtime essentials. Never inherit process.env, proxy variables,
// user credentials, Python paths or caller-supplied process options.
export function cleanVoiceEnv(_cwd) {
  // Host startByteProcess supplies private HOME/TEMP/SystemRoot itself.
  return { OMP_NUM_THREADS: '2', PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' }
}
export function requirePorts(ctx, names) {
  for (const [owner, method] of names) if (typeof ctx[owner]?.[method] !== 'function') fail('LH_NOT_READY', 503)
}
export async function inventory(directory) {
  await plain(directory, { directory: true })
  const records = []
  async function walk(relative = '') {
    const current = relative ? path.join(directory, ...relative.split('/')) : directory
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      if (/[\\/:\u0000-\u001f\u007f]/.test(entry.name) || entry.name === '..' || entry.name.includes(':')) fail('LH_STORAGE_UNSAFE', 500)
      const name = relative ? `${relative}/${entry.name}` : entry.name
      if (records.length >= 12000 || name.length > 500 || entry.isSymbolicLink()) fail('LH_STORAGE_UNSAFE', 500)
      if (entry.isDirectory()) { await plain(path.join(directory, ...name.split('/')), { directory: true }); await walk(name) }
      else { const file = contained(directory, path.join(directory, ...name.split('/'))); records.push({ name, ...await hashFile(file) }) }
    }
  }
  await walk()
  if (!records.length) fail('LH_STORAGE_UNSAFE', 500)
  return records.sort((a, b) => a.name.localeCompare(b.name))
}
export async function checkInventory(directory, records) {
  if (!Array.isArray(records) || !records.length || records.length > 12000) fail('LH_STORAGE_UNSAFE', 500)
  const actualNames = (await inventory(directory)).map(row => row.name)
  if (JSON.stringify(actualNames) !== JSON.stringify(records.map(row => row.name).sort((a, b) => a.localeCompare(b)))) fail('LH_STORAGE_UNSAFE', 500)
  for (const row of records) {
    if (!isDigest(row.sha256) || !Number.isSafeInteger(row.size) || row.size < 0) fail('LH_STORAGE_UNSAFE', 500)
    const actual = await hashFile(contained(directory, path.join(directory, ...row.name.split('/'))))
    if (actual.sha256 !== row.sha256 || actual.size !== row.size) fail('LH_STORAGE_UNSAFE', 500)
  }
  return true
}
export function findFile(directory, records, name) {
  const matches = records.filter(row => row.name.split('/').at(-1) === name)
  if (matches.length !== 1) fail('LH_NOT_READY', 409)
  return path.join(directory, ...matches[0].name.split('/'))
}
export function verifyCatalogExecutables(entry, records, required = []) {
  const pins = entry.executables ?? []
  if (!Array.isArray(pins) || pins.length > 256) fail('LH_STORAGE_UNSAFE', 500)
  const seen = new Set()
  for (const pin of pins) {
    if (!pin || typeof pin.path !== 'string' || seen.has(pin.path) || !isDigest(pin.sha256) || (pin.size !== undefined && (!Number.isSafeInteger(pin.size) || pin.size <= 0))) fail('LH_STORAGE_UNSAFE', 500)
    seen.add(pin.path)
    const actual = records.find(row => row.name === pin.path)
    if (!actual || actual.sha256 !== pin.sha256 || (pin.size !== undefined && actual.size !== pin.size)) fail('LH_STORAGE_UNSAFE', 500)
  }
  for (const name of required) {
    const matches = records.filter(row => row.name.split('/').at(-1) === name)
    if (matches.length !== 1 || !seen.has(matches[0].name)) fail('LH_NOT_READY', 503)
  }
}
export async function ensureCatalogFiles(ctx, entryId, expected, job) {
  requirePorts(ctx, [['downloads', 'ensure']]); aborted(job.signal)
  const result = await ctx.downloads.ensure({ entryId }, job)
  if (!Array.isArray(result.files) || result.files.length !== expected.length) fail('LH_OPERATION_FAILED')
  const files = []
  for (const specification of expected) {
    const row = result.files.find(item => item.sha256 === specification.sha256 && item.size === specification.size)
    if (!row || typeof row.path !== 'string' || !path.isAbsolute(row.path)) fail('LH_STORAGE_UNSAFE', 500)
    const actual = await hashFile(row.path)
    if (actual.sha256 !== specification.sha256 || actual.size !== specification.size) fail('LH_STORAGE_UNSAFE', 500)
    files.push({ path: row.path, ...actual })
  }
  aborted(job.signal); return files
}
export async function runOwned(ctx, executable, args, { cwd, signal, timeoutMs = 60000, maxOutput = 65536 } = {}) {
  requirePorts(ctx, [['process', 'spawn']])
  if (!path.isAbsolute(executable) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) fail('LH_INVALID_INPUT')
  await plain(executable)
  aborted(signal)
  const controller = new AbortController(), combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(new Error('LH_OPERATION_FAILED')), timeoutMs)
  let output = '', captured = 0, handle
  const capture = bytes => { captured += Buffer.byteLength(bytes); if (captured > maxOutput) controller.abort(new Error('LH_BODY_TOO_LARGE')); else output += String(bytes) }
  let exitResolve
  const exited = new Promise(resolve => { exitResolve = resolve })
  try {
    handle = await ctx.process.spawn([executable, ...args], { cwd, env: cleanVoiceEnv(cwd), signal: combined, onStdout: capture, onStderr: () => {}, onExit: result => exitResolve(result) })
    // onExit is the frozen port's authority. No raw process object escapes.
    const abort = () => exitResolve({ code: null, signal: 'aborted' })
    combined.addEventListener('abort', abort, { once: true })
    if (combined.aborted) abort()
    const result = await exited
    combined.removeEventListener('abort', abort)
    aborted(combined)
    if (result?.code !== 0 || result.signal) fail('LH_OPERATION_FAILED', 502)
    return { output }
  } finally { clearTimeout(timer); await handle?.stop?.().catch(() => {}) }
}
export async function readState(root, name = 'state.json') {
  const file = await boundary(root, name)
  if (!await plain(file, { missing: true })) return null
  if ((await fs.stat(file)).size > 2 * 1024 * 1024) fail('LH_STORAGE_UNSAFE', 500)
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail('LH_STORAGE_FAILED', 500) }
}
export async function persistState(root, value, signal) { aborted(signal); await writeAtomic(root, 'state.json', value) }
export async function discard(root, target) { await removeOwned(root, target) }
export async function makeDirectory(root, relative) {
  await plain(root, { directory: true })
  let current = root
  for (const part of relative.split('/')) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(part) || part.includes('..')) fail('LH_INVALID_INPUT')
    current = path.join(current, part)
    await fs.mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    await plain(current, { directory: true })
  }
  return current
}





