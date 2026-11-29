/** Exercise the real published payload with no external Bun and no network dependency. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { backupPackage, restoreBackup, listPackageFiles } from '../src/updater.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const metadata = JSON.parse(fs.readFileSync(path.join(root, 'vendor/bun/runtime.json')))
const entry = metadata.binaries[`${process.platform}-${process.arch}`]
if (!entry) {
  console.log(`No bundled Bun for ${process.platform}-${process.arch}; payload checks run separately; external discovery is covered by bun-fetch-test`)
  process.exit(0)
}
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bun-'))
const pkgDir = path.join(scratch, '安装 空格', 'node_modules/dsh-our-free-model')
const home = path.join(scratch, 'empty-home')
const previousEnv = { ...process.env }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json')))
let server
let release
let checks = 0
const check = async (name, run) => { await run(); console.log(`ok ${++checks} - ${name}`) }
try {
  // Node 22 cpSync mishandles Unicode Windows paths (nodejs/node#61950).
  for (const relative of ['package.json', ...pkg.files]) {
    await fs.promises.cp(path.join(root, relative), path.join(pkgDir, relative), { recursive: true })
  }
  await check('updater includes Bun metadata, notices and parts in backup and rollback', async () => {
    const files = listPackageFiles(pkgDir)
    for (const relative of ['vendor/bun/runtime.json', 'vendor/bun/LICENSE', 'vendor/bun/NOTICE.md', ...entry.compressed.parts.map(part => part.path)]) {
      assert(files.includes(relative), `Missing rollback file: ${relative}`)
    }
    const backup = path.join(scratch, 'backup')
    await backupPackage(pkgDir, backup)
    fs.writeFileSync(path.join(pkgDir, 'vendor/bun/runtime.json'), 'corrupt')
    restoreBackup(backup, pkgDir)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pkgDir, 'vendor/bun/runtime.json'))), metadata)
  })
  fs.mkdirSync(home)
  Object.assign(process.env, { PATH: '', HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    DSH_HOME: home, OUR_FREE_MODEL_FREE_TRANSPORT: 'auto',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost' })
  for (const key of ['OUR_FREE_MODEL_BUN', 'BUN_INSTALL', 'NODE_OPTIONS', 'NODE_PATH']) delete process.env[key]
  const runtime = await import(pathToFileURL(path.join(pkgDir, 'src/bun-fetch.js')).href)
  let executable
  await check('offline package is ready with no external Bun; concurrent first use restores the pinned executable', async () => {
    assert.equal(runtime.findBunExecutable(), undefined)
    assert.equal(runtime.hasBunRuntime(), true)
    assert.equal(fs.existsSync(path.join(home, 'our-free-model/bun')), false)
    const files = await Promise.all(Array.from({ length: 8 }, () => runtime.resolveBunExecutable()))
    assert.equal(new Set(files).size, 1)
    executable = files[0]
    assert(executable.startsWith(home + path.sep))
    assert.equal(sha(fs.readFileSync(executable)), entry.sha256)
    assert.equal(fs.readdirSync(path.dirname(executable)).length, 1)
    assert.equal(execFileSync(executable, ['--revision'], { encoding: 'utf8', windowsHide: true }).trim(), `${metadata.version}+${metadata.revision.slice(0, 9)}`)
  })
  await check('valid explicit override wins; stale override falls back to bundled Bun', async () => {
    process.env.OUR_FREE_MODEL_BUN = process.execPath
    assert.equal(await runtime.resolveBunExecutable(), process.execPath)
    process.env.OUR_FREE_MODEL_BUN = path.join(home, 'missing.exe')
    assert.equal(await runtime.resolveBunExecutable(), executable)
    delete process.env.OUR_FREE_MODEL_BUN
    const external = path.join(home, '.bun/bin/bun.exe')
    fs.mkdirSync(path.dirname(external), { recursive: true })
    fs.writeFileSync(external, '')
    assert.equal(runtime.findBunExecutable(), external)
    assert.equal(await runtime.resolveBunExecutable(), executable, 'bundled runtime must precede normal external discovery')
    fs.unlinkSync(external)
  })
  await check('deleted and corrupt caches heal without restarting the plugin', async () => {
    for (const corrupt of [false, true]) {
      if (corrupt) fs.writeFileSync(executable, Buffer.alloc(entry.compressed.outputSize))
      else fs.unlinkSync(executable)
      assert.equal(await runtime.resolveBunExecutable(), executable)
      assert.equal(sha(fs.readFileSync(executable)), entry.sha256)
    }
  })
  server = http.createServer(async (req, res) => {
    if (req.url === '/stream') {
      res.write('first')
      release = () => res.end('second')
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.end(Buffer.concat(chunks))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  await check('bundled Bun serves byte requests and streams through the unmodified worker protocol', async () => {
    const bytes = Uint8Array.from([0, 255, 128, 10, 13])
    const response = await runtime.bunFetch(url, { method: 'POST', body: bytes })
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(bytes))
    const stream = await runtime.bunFetch(url + '/stream')
    const reader = stream.body.getReader()
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'first')
    release()
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'second')
    assert.equal((await reader.read()).done, true)
  })
  await check('aborting while preparing the runtime never sends a request', async () => {
    const controller = new AbortController()
    const request = runtime.bunFetch(url, { signal: controller.signal })
    controller.abort()
    await assert.rejects(request, { name: 'AbortError' })
  })
  await check('damaged and missing shipped parts fail closed and leave no executable or temporary files', async () => {
    const external = path.join(home, '.bun/bin/bun.exe')
    fs.writeFileSync(external, '')
    const part = path.join(pkgDir, entry.compressed.parts[0].path)
    const original = fs.readFileSync(part)
    fs.unlinkSync(executable)
    const corrupt = Buffer.from(original); corrupt[100] ^= 1
    fs.writeFileSync(part, corrupt)
    await assert.rejects(runtime.resolveBunExecutable(), error => error.laneConfig && /Bundled Bun verification/.test(error.message))
    assert.deepEqual(fs.readdirSync(path.dirname(executable)), [])
    fs.unlinkSync(part)
    assert.equal(runtime.hasBunRuntime(), false)
    await assert.rejects(runtime.resolveBunExecutable(), /Bundled Bun verification/)
    fs.writeFileSync(part, original)
    assert.equal(await runtime.resolveBunExecutable(), executable)
    fs.unlinkSync(external)
  })
  await check('malformed bundled metadata is a transport error; explicit override still works', async () => {
    const file = path.join(pkgDir, 'vendor/bun/runtime.json')
    const original = fs.readFileSync(file)
    const external = path.join(home, '.bun/bin/bun.exe')
    fs.writeFileSync(external, '')
    for (const contents of ['invalid JSON', '{}', null]) {
      if (contents === null) fs.unlinkSync(file)
      else fs.writeFileSync(file, contents)
      assert.equal(runtime.hasBunRuntime(), false)
      await assert.rejects(runtime.resolveBunExecutable(), error => error.laneConfig && /Bundled Bun verification/.test(error.message))
    }
    process.env.OUR_FREE_MODEL_BUN = process.execPath
    assert.equal(await runtime.resolveBunExecutable(), process.execPath)
    delete process.env.OUR_FREE_MODEL_BUN
    fs.writeFileSync(file, original)
    fs.unlinkSync(external)
  })
  await check('an unwritable runtime location fails clearly without using external Bun', async () => {
    const blocked = path.join(home, 'not-a-directory')
    fs.writeFileSync(blocked, '')
    process.env.DSH_HOME = blocked
    try { await assert.rejects(runtime.resolveBunExecutable(), error => error.laneConfig === true) }
    finally { process.env.DSH_HOME = home }
  })
  await check('packages without a bundled runtime keep external discovery', async () => {
    const vendor = path.join(pkgDir, 'vendor/bun')
    const saved = path.join(scratch, 'saved-bun-vendor')
    fs.renameSync(vendor, saved)
    const external = path.join(home, '.bun/bin/bun.exe')
    fs.writeFileSync(external, '')
    try {
      assert.equal(runtime.hasBunRuntime(), true)
      assert.equal(await runtime.resolveBunExecutable(), external)
    } finally { fs.renameSync(saved, vendor); fs.unlinkSync(external) }
  })
  console.log(`${checks}/${checks} real bundled Bun checks passed without external installation or runtime download`)
} finally {
  server?.closeAllConnections()
  if (server) await new Promise(resolve => server.close(resolve))
  for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key]
  Object.assign(process.env, previousEnv)
  fs.rmSync(scratch, { recursive: true, force: true })
}
