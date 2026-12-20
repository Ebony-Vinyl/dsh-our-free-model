import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
const { PluginUpdater, parseManifest, signManifest, restoreBackup, backupPackage, downloadManifest } = await import(process.env.OFM_UPDATER_TEST_MODULE ?? '../src/updater.js')

const windows = process.platform === 'win32'
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const legacyRel = 'vendor/magpie/bin/magpie-win32-x64.exe'
const partRel = 'src/engine-parts/magpie-win32-x64.exe.001.part'
const fixturePath = fileURLToPath(new URL('./fixtures/updater-file-lock.ps1', import.meta.url))

function writeFiles(directory, files) {
  for (const [relative, bytes] of Object.entries(files)) {
    const target = path.join(directory, ...relative.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, bytes)
  }
}

async function lockFiles(directory, paths) {
  const config = path.join(directory, `locks-${crypto.randomUUID()}.json`)
  fs.writeFileSync(config, JSON.stringify({ paths }))
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixturePath, '-Config', config], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', bytes => { stderr += bytes })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`native file lock timed out: ${stderr}`)), 15000)
    let output = ''
    child.stdout.on('data', bytes => {
      output += bytes
      if (output.includes('LOCKED')) { clearTimeout(timer); resolve() }
    })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`native file lock exited ${code}: ${stderr}`)) })
  }).catch(error => { child.kill(); throw error })
  return async () => {
    const exit = once(child, 'exit')
    child.stdin.end('\n')
    await exit
  }
}

async function releaseFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-update-windows-'))
  const pkgDir = path.join(directory, 'plugin')
  const dataDir = path.join(directory, 'data')
  const oldFiles = {
    'package.json': JSON.stringify({ type: 'module', version: '3.0.1', files: ['index.js', 'client.js', 'vendor/magpie/bin', 'src/engine-parts'] }),
    'index.js': 'export const version = "3.0.1"\n',
    'client.js': 'old-client\n',
  }
  const files = {
    'package.json': JSON.stringify({ type: 'module', version: '3.1.0', files: ['index.js', 'client.js'] }),
    'index.js': 'export const version = "3.1.0"; export function apply() { return version }\n',
    'client.js': 'new-client\n',
  }
  writeFiles(pkgDir, { ...oldFiles, [legacyRel]: 'running image bytes', [partRel]: 'legacy shard bytes' })
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const manifestPublicKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const unsigned = { version: '3.1.0', base: '../', files: Object.entries(files).map(([relative, bytes]) => ({ path: relative, size: Buffer.byteLength(bytes), sha256: hash(bytes) })) }
  const manifest = { ...unsigned, signature: signManifest(parseManifest(unsigned), privateKey) }
  const payloads = { ...files, 'feed/manifest.json': JSON.stringify(manifest) }
  const server = http.createServer((request, response) => {
    response.setHeader('connection', 'close')
    const relative = new URL(request.url, 'http://localhost').pathname.slice(1)
    const bytes = payloads[relative]
    response.writeHead(bytes === undefined ? 404 : 200)
    response.end(bytes)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const source = `http://127.0.0.1:${server.address().port}/feed/manifest.json`
  const fetchImpl = (url, options) => {
    assert.equal(new URL(url).hostname, '127.0.0.1', 'the fixture permits only loopback requests')
    return fetch(url, options)
  }
  const updater = (options = {}) => new PluginUpdater({ pkgDir, dataDir, settings: () => ({}), manifestPublicKey, defaultSources: [source], fetchImpl, runningVersion: '3.0.1', ...options })
  return {
    directory, pkgDir, dataDir, oldFiles, files, updater, manifestPublicKey, manifest,
    legacy: path.join(pkgDir, ...legacyRel.split('/')),
    part: path.join(pkgDir, ...partRel.split('/')),
    async close() {
      await new Promise(resolve => server.close(resolve))
      assert.equal(path.dirname(path.resolve(directory)), fs.realpathSync(os.tmpdir()))
      fs.rmSync(directory, { recursive: true, force: true })
    },
  }
}

test('signed 3.1.0 wins over an earlier successful 3.0.0 manifest from local HTTP', async () => {
  const fixture = await releaseFixture()
  const older = { ...fixture.manifest, version: '3.0.0' }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
  const verifyKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const documents = [older, fixture.manifest].map(document => ({ ...document, signature: signManifest(parseManifest(document), privateKey) }))
  const requests = []
  const server = http.createServer((request, response) => {
    requests.push(request.url)
    response.end(JSON.stringify(documents[request.url === '/old' ? 0 : 1]))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    const selected = await downloadManifest([`${origin}/old`, `${origin}/latest`], { verifyKey })
    assert.equal(selected.manifest.version, '3.1.0')
    assert.deepEqual(requests, ['/old', '/latest'])
  } finally {
    await new Promise(resolve => server.close(resolve))
    await fixture.close()
  }
})

test('v3.0.1 source reproduces native exe deletion failure followed by rollback copy failure', { skip: !windows }, async () => {
  const fixture = await releaseFixture()
  const unlock = await lockFiles(fixture.directory, [fixture.legacy])
  try {
    const source = execFileSync('git', ['show', 'v3.0.1:src/updater.js'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', windowsHide: true })
    const historicalFile = path.join(fixture.directory, 'historical-updater.mjs')
    const historical = source.replace(/from '(\.\/[^']+)'/g, (match, relative) => `from '${new URL(relative, new URL('../src/updater.js', import.meta.url)).href}'`)
    fs.writeFileSync(historicalFile, historical)
    const legacy = await import(pathToFileURL(historicalFile).href)
    const backup = path.join(fixture.dataDir, 'legacy-rollback')
    const stage = path.join(fixture.dataDir, 'legacy-stage')
    await legacy.backupPackage(fixture.pkgDir, backup)
    writeFiles(stage, fixture.files)
    await assert.rejects(() => legacy.installStaged(stage, fixture.pkgDir, Object.keys(fixture.files)), error => {
      assert.match(error.code, /EPERM|EACCES|EBUSY/)
      assert.match(error.path, /magpie-win32-x64\.exe/)
      console.log(`historical delete failure: ${error.code} ${error.syscall} magpie-win32-x64.exe`)
      return true
    })
    assert.throws(() => legacy.restoreBackup(backup, fixture.pkgDir), error => {
      assert.match(error.message, /rollback incomplete.*copyfile.*magpie-win32-x64\.exe/)
      console.log(`historical rollback failure: ${error.message.split(';')[0]}`)
      return true
    })
  } finally {
    await unlock()
    await fixture.close()
  }
})

test('native Windows locks allow migration, keep rollback payloads, and defer cleanup until engine stop', { skip: !windows }, async () => {
  const fixture = await releaseFixture()
  const unlock = await lockFiles(fixture.directory, [fixture.legacy, fixture.part])
  let released = false
  try {
    assert.throws(() => fs.rmSync(fixture.legacy), error => ['EPERM', 'EACCES', 'EBUSY'].includes(error.code))
    const updater = fixture.updater()
    let paused = false
    const result = await updater.apply({
      beforeInstall: () => { paused = true },
      activate: async () => ({ ok: true, version: '3.1.0' }),
    })
    assert.equal(paused, true)
    assert.equal(result.version, '3.1.0')
    assert.equal(result.retained.length, 2)
    for (const relative of [legacyRel, partRel]) assert.equal(fs.existsSync(path.join(updater.backupDir, ...relative.split('/'))), true)
    assert.equal(JSON.parse(fs.readFileSync(updater.cleanupFile, 'utf8')).files.length, 2)
    await unlock()
    released = true
    assert.deepEqual(updater.retryDeferredCleanup(), [])
    assert.equal(fs.existsSync(fixture.legacy), false)
    assert.equal(fs.existsSync(fixture.part), false)
    assert.deepEqual(JSON.parse(fs.readFileSync(updater.cleanupFile, 'utf8')).files, [])
  } finally {
    if (!released) await unlock()
    await fixture.close()
  }
})

test('native Windows lock rollback ignores a mismatching historical exe backup', { skip: !windows }, async () => {
  const fixture = await releaseFixture()
  const unlock = await lockFiles(fixture.directory, [fixture.legacy, path.join(fixture.pkgDir, 'client.js')])
  let released = false
  try {
    const updater = fixture.updater()
    await assert.rejects(() => updater.apply(), error => error.code === 'UPDATE_FILE_LOCKED' && /previous files restored/.test(error.message) && /Recovery:/.test(error.message))
    assert.equal(updater.status().phase, 'rolled-back')
    assert.equal(updater.status().recoveryRequired, false)
    for (const [relative, bytes] of Object.entries(fixture.oldFiles)) assert.equal(fs.readFileSync(path.join(fixture.pkgDir, relative), 'utf8'), bytes)
    const runnable = await import(pathToFileURL(path.join(fixture.pkgDir, 'index.js')).href)
    assert.equal(runnable.version, '3.0.1')
    const historical = Buffer.from('historical backup must never overwrite the live image')
    writeFiles(updater.backupDir, { [legacyRel]: historical })
    const receiptFile = path.join(updater.backupDir, '.ofm-backup.json')
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'))
    const legacyEntry = { path: legacyRel, size: historical.length, sha256: hash(historical) }
    const index = receipt.files.findIndex(row => row.path === legacyRel)
    if (index >= 0) receipt.files[index] = legacyEntry
    else receipt.files.push(legacyEntry)
    fs.writeFileSync(receiptFile, JSON.stringify(receipt))
    fs.writeFileSync(path.join(fixture.pkgDir, 'index.js'), 'broken candidate')
    restoreBackup(updater.backupDir, fixture.pkgDir)
    assert.equal(fs.readFileSync(path.join(fixture.pkgDir, 'index.js'), 'utf8'), fixture.oldFiles['index.js'])
    assert.equal(fs.readFileSync(fixture.legacy, 'utf8'), 'running image bytes')
    await unlock()
    released = true
  } finally {
    if (!released) await unlock()
    await fixture.close()
  }
})

test('startup migration retries durable native locks and commits verified pending release after restart', { skip: !windows }, async () => {
  const fixture = await releaseFixture()
  const unlock = await lockFiles(fixture.directory, [fixture.legacy])
  let released = false
  try {
    const updater = fixture.updater()
    const result = await updater.apply({ activate: async () => ({ ok: false, restored: true, restartRequired: true }) })
    assert.equal(result.restartRequired, true)
    assert.equal(updater.status().phase, 'awaiting-start')
    assert.equal(fixture.updater().status().restartRequired, true)
    await unlock()
    released = true
    // A real restart loads the temporary recovery entry. Importing it is the
    // startup acknowledgement; constructing PluginUpdater alone cannot publish
    // the final entry or clear the transaction journal.
    const plugin = await import(pathToFileURL(path.join(fixture.pkgDir, 'index.js')).href)
    assert.equal(await plugin.apply(), plugin.version)
    const restarted = fixture.updater({ runningVersion: '3.1.0', processEpoch: crypto.randomUUID() })
    assert.equal(fs.existsSync(fixture.legacy), false)
    assert.equal(restarted.status().phase, 'complete')
    assert.equal(restarted.status().restartRequired, false)
    assert.equal(restarted.status().recoveryRequired, false)
  } finally {
    if (!released) await unlock()
    await fixture.close()
  }
})

test('startup keeps legacy payloads for rollback instead of migrating them implicitly', { skip: !windows }, async () => {
  const fixture = await releaseFixture()
  try {
    fs.writeFileSync(path.join(fixture.pkgDir, 'package.json'), JSON.stringify({ version: '3.0.1', files: ['index.js', 'client.js'] }))
    const unlock = await lockFiles(fixture.directory, [fixture.legacy, fixture.part])
    try {
      const updater = fixture.updater()
      assert.equal(updater.status().cleanupPending.length, 0)
      await backupPackage(fixture.pkgDir, updater.backupDir)
      for (const relative of [legacyRel, partRel]) assert.equal(fs.existsSync(path.join(updater.backupDir, ...relative.split('/'))), true)
    } finally { await unlock() }
    const restarted = fixture.updater()
    assert.deepEqual(restarted.status().cleanupPending, [])
    assert.equal(fs.existsSync(fixture.legacy), true)
    assert.equal(fs.existsSync(fixture.part), true)
  } finally { await fixture.close() }
})
