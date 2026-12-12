import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createEvents } from '../../events.mjs'
import { createJobs } from '../../jobs.mjs'
import { hashFile } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { BUN_RELEASE_ASSETS, BUN_VERSION, bunAssetFor, createBunRuntimeModule } from '../bun.mjs'

const hex = bytes => createHash('sha256').update(bytes).digest('hex')
const digestBytes = Buffer.from('synthetic Bun release archive fixture')

function fixtureAssets(sha256 = hex(digestBytes), sizeBytes = digestBytes.length) {
  return { win32: { x64: { standard: { name: 'bun-windows-x64.zip', sha256, sizeBytes } } } }
}

function memoryStore() {
  const data = new Map()
  return {
    read: async (area, name, fallback) => structuredClone(data.get(`${area}/${name}`) ?? fallback),
    write: async (area, name, value) => { data.set(`${area}/${name}`, structuredClone(value)) },
  }
}

async function withFixture(run, { network, archive, processPort, assets = fixtureAssets(), platform = 'win32', arch = 'x64' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-bun-runtime-'))
  const events = createEvents()
  const jobs = await createJobs({ store: memoryStore(), events })
  let runtime
  const defaultNetwork = {
    async fetchGithubReleaseAsset(url, options) {
      assert.equal(new URL(url).hostname, 'github.com')
      assert.equal(options.method, 'GET')
      assert.equal(options.redirect, 'manual')
      return new Response(digestBytes, { status: 200, headers: { 'content-length': String(digestBytes.length) } })
    },
  }
  const defaultArchive = {
    async extract(archivePath, destination, options) {
      assert.equal(await fs.readFile(archivePath).then(hex), assets.win32.x64.standard.sha256)
      assert.equal(options.maxBytes, 512 * 1024 * 1024)
      await fs.mkdir(destination, { recursive: false })
      const name = 'bun-windows-x64/bun.exe'
      const executable = path.join(destination, 'bun-windows-x64', 'bun.exe')
      await fs.mkdir(path.dirname(executable))
      await fs.writeFile(executable, 'synthetic bun executable')
      await fs.chmod(executable, 0o700)
      return { files: [{ name, path: executable, size: (await fs.stat(executable)).size }] }
    },
  }
  const defaultProcess = {
    async spawn(argv, options) {
      assert.deepEqual(argv.slice(1), ['--version'])
      assert.deepEqual(options.env, {})
      assert.equal(path.basename(argv[0]), 'bun.exe')
      const executable = await hashFile(argv[0], { executable: true })
      assert.equal(await runtime.verifyExecutable({ path: argv[0], sha256: executable.sha256 }), true)
      queueMicrotask(() => {
        options.onStdout(Buffer.from(`${BUN_VERSION}\n`))
        options.onExit({ code: 0, signal: null })
      })
      return { stop: async () => {} }
    },
  }
  runtime = await createBunRuntimeModule({ dataDir: root, jobs, events, clock: () => Date.parse('2026-12-12T00:00:00.000Z') }, {
    platform, arch, assets, network: network ?? defaultNetwork, archive: archive ?? defaultArchive,
    process: processPort ?? defaultProcess, systemCandidates: [],
  })
  try { await run({ root, jobs, events, runtime }) }
  finally {
    await runtime.close()
    await jobs.close()
    events.close()
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

const route = (runtime, method, pathname) => runtime.routes.find(row => row.method === method && row.path === pathname)
const stageNames = async root => {
  const directory = path.join(root, 'runtime', 'bun')
  try { return (await fs.readdir(directory)).filter(name => name.startsWith('.staging-')) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

test('release table pins all supported v1.4.5 assets and rejects unsupported baseline CPUs', () => {
  assert.equal(BUN_VERSION, '1.4.5')
  assert.equal(bunAssetFor('win32', 'x64', false).sizeBytes, 54_437_990)
  assert.equal(bunAssetFor('win32', 'x64', false).sha256, '815ab45ec7f549abf87e6869584b506eab088e24225683957b7e150b47d6de30')
  assert.equal(bunAssetFor('win32', 'arm64', false).sha256, '41f57d49c3c6811888d9633c569e40b4eb1f7e92b5e5336e3abd3af03187d77a')
  assert.equal(bunAssetFor('darwin', 'arm64', false).sha256, 'b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10')
  assert.equal(bunAssetFor('darwin', 'x64', false).sha256, 'a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd')
  assert.equal(bunAssetFor('linux', 'x64', false).sha256, '94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb')
  assert.equal(bunAssetFor('linux', 'arm64', false).sha256, '18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84')
  assert.equal(bunAssetFor('win32', 'x64', true).sha256, '3c081c73865e7a3453a9d514cc2ba3d699880621bcf67bb17241ff5194cb1d4b')
  assert.equal(bunAssetFor('darwin', 'x64', true).sha256, 'fb0121739a7e80e7511b6bfe4d2116422b48ba18a013acadef0c425348e95891')
  assert.equal(bunAssetFor('linux', 'x64', true).sha256, 'dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463')
  assert.throws(() => bunAssetFor('win32', 'arm64', true), { code: 'LH_NOT_SUPPORTED' })
  assert.equal(Object.keys(BUN_RELEASE_ASSETS).length, 3)
})

test('status is honest and read-only until a user action starts installation', async () => {
  await withFixture(async ({ root, runtime }) => {
    const status = await route(runtime, 'GET', '/runtime/bun/status').handle({})
    assert.equal(status.managed.state, 'not-installed')
    assert.deepEqual(status.platform, { os: 'win32', arch: 'x64' })
    assert.equal(status.asset.sizeBytes, digestBytes.length)
    assert.deepEqual(status.system, { available: false, version: null, path: null })
    await assert.rejects(fs.stat(path.join(root, 'runtime')), { code: 'ENOENT' })
  })
})

test('install streams a pinned asset, verifies it, extracts, checks Bun version, then atomically activates', async () => {
  const phases = []
  await withFixture(async ({ root, jobs, events, runtime }) => {
    const unsubscribe = events.subscribe(event => {
      const phase = event.data?.phase
      if (['download', 'extract', 'verify', 'activate'].includes(phase) && phases.at(-1) !== phase) phases.push(phase)
    })
    const started = await route(runtime, 'POST', '/runtime/bun/install').handle({ body: { baseline: false } })
    const result = await jobs.wait(started.jobId)
    unsubscribe()
    assert.equal(result.state, 'succeeded')
    assert.deepEqual(phases, ['download', 'extract', 'verify', 'activate'])
    assert.equal(result.result.path, 'runtime/bun/1.4.5/bun.exe')
    const active = JSON.parse(await fs.readFile(path.join(root, 'runtime', 'bun', 'active.json'), 'utf8'))
    assert.deepEqual(Object.keys(active).sort(), ['installedAt', 'path', 'sha256', 'version'])
    assert.equal(active.version, BUN_VERSION)
    assert.equal(active.sha256, hex(digestBytes))
    const status = await route(runtime, 'GET', '/runtime/bun/status').handle({})
    assert.equal(status.managed.state, 'ready')
    assert.equal(status.managed.version, BUN_VERSION)
    assert.equal(status.managed.path, 'runtime/bun/1.4.5/bun.exe')
    assert.deepEqual(await stageNames(root), [])
  }, {
    network: {
      async fetchGithubReleaseAsset(url, options) {
        assert.match(url, /^https:\/\/github\.com\/oven-sh\/bun\/releases\/download\/bun-v1\.4\.5\//)
        assert.equal(options.redirect, 'manual')
        return new Response(digestBytes, { status: 200, headers: { 'content-length': String(digestBytes.length) } })
      },
    },
    archive: {
      async extract(archivePath, destination) {
        assert.equal(await fs.readFile(archivePath).then(hex), hex(digestBytes))
        await fs.mkdir(destination)
        const name = 'bun-windows-x64/bun.exe', executable = path.join(destination, 'bun-windows-x64', 'bun.exe')
        await fs.mkdir(path.dirname(executable)); await fs.writeFile(executable, 'synthetic bun executable'); await fs.chmod(executable, 0o700)
        return { files: [{ name, path: executable, size: (await fs.stat(executable)).size }] }
      },
    },
  })
  assert.deepEqual(phases, ['download', 'extract', 'verify', 'activate'])
})

test('repeat install verifies the existing executable without downloading and repairs changed bytes', async () => {
  let requests = 0
  await withFixture(async ({ root, runtime }) => {
    const install = () => runtime.install({ signal: new AbortController().signal })
    const first = await install()
    const activePath = path.join(root, 'runtime', 'bun', 'active.json')
    const before = await fs.readFile(activePath, 'utf8')
    const phases = []
    assert.deepEqual(await runtime.install({ signal: new AbortController().signal, onProgress: value => phases.push(value.phase) }), first)
    assert.equal(requests, 1)
    assert.deepEqual(phases, ['verify'])
    assert.equal(await fs.readFile(activePath, 'utf8'), before)
    await fs.writeFile(path.join(root, first.path), 'damaged executable')
    assert.deepEqual(await install(), first)
    assert.equal(requests, 2)
    assert.equal(await fs.readFile(path.join(root, first.path), 'utf8'), 'synthetic bun executable')
    assert.deepEqual(await stageNames(root), [])
  }, { network: { async fetchGithubReleaseAsset() {
    requests++
    return new Response(digestBytes, { status: 200, headers: { 'content-length': String(digestBytes.length) } })
  } } })
})

test('hash mismatch leaves no active record or staging files and never executes the archive', async () => {
  const assets = fixtureAssets('f'.repeat(64))
  await withFixture(async ({ root, runtime }) => {
    await assert.rejects(runtime.install({ version: BUN_VERSION, signal: new AbortController().signal }), { code: 'LH_STORAGE_UNSAFE' })
    await assert.rejects(fs.stat(path.join(root, 'runtime', 'bun', 'active.json')), { code: 'ENOENT' })
    assert.deepEqual(await stageNames(root), [])
  }, {
    assets,
    archive: { extract: async () => assert.fail('hash mismatch must fail before extraction') },
    processPort: { spawn: async () => assert.fail('hash mismatch must fail before execution') },
  })
})

test('redirects to hosts outside the release allowlist are rejected before a second request', async () => {
  let requests = 0
  await withFixture(async ({ root, runtime }) => {
    await assert.rejects(runtime.install({ version: BUN_VERSION, signal: new AbortController().signal }), { code: 'LH_FORBIDDEN' })
    await assert.rejects(fs.stat(path.join(root, 'runtime', 'bun', 'active.json')), { code: 'ENOENT' })
    assert.deepEqual(await stageNames(root), [])
  }, {
    network: { async fetchGithubReleaseAsset() {
      requests++
      return new Response(null, { status: 302, headers: { location: 'https://unlisted.example.invalid/bun.zip' } })
    } },
    archive: { extract: async () => assert.fail('unlisted redirect must fail before extraction') },
    processPort: { spawn: async () => assert.fail('unlisted redirect must fail before execution') },
  })
  assert.equal(requests, 1)
})

test('job cancellation cleans the staging directory and records a cancelled result', async () => {
  let entered, release
  const waiting = new Promise(resolve => { entered = resolve })
  const responseGate = new Promise(resolve => { release = resolve })
  await withFixture(async ({ root, jobs, runtime }) => {
    const queued = await route(runtime, 'POST', '/runtime/bun/install').handle({ body: {} })
    await waiting
    jobs.cancel(queued.jobId)
    release(new Response(digestBytes, { status: 200, headers: { 'content-length': String(digestBytes.length) } }))
    const final = await jobs.wait(queued.jobId)
    assert.equal(final.state, 'cancelled')
    assert.equal(final.errorCode, 'LH_CANCELLED')
    assert.deepEqual(await stageNames(root), [])
    await assert.rejects(fs.stat(path.join(root, 'runtime', 'bun', 'active.json')), { code: 'ENOENT' })
  }, {
    network: { async fetchGithubReleaseAsset(_url, { signal }) {
      entered()
      const response = await responseGate
      signal.throwIfAborted()
      return response
    } },
    archive: { extract: async () => assert.fail('cancelled download must not extract') },
    processPort: { spawn: async () => assert.fail('cancelled download must not execute') },
  })
})

test('remove deletes only the active OFM-owned version directory', async () => {
  await withFixture(async ({ root, jobs, runtime }) => {
    const install = await route(runtime, 'POST', '/runtime/bun/install').handle({ body: {} })
    assert.equal((await jobs.wait(install.jobId)).state, 'succeeded')
    const managed = path.join(root, 'runtime', 'bun')
    const unrelated = path.join(managed, '1.4.6')
    await fs.mkdir(unrelated); await fs.writeFile(path.join(unrelated, 'user-file.txt'), 'preserve')
    const removal = await route(runtime, 'POST', '/runtime/bun/remove').handle({ body: {} })
    const result = await jobs.wait(removal.jobId)
    assert.equal(result.state, 'succeeded')
    assert.equal(result.result.version, BUN_VERSION)
    await assert.rejects(fs.stat(path.join(managed, BUN_VERSION)), { code: 'ENOENT' })
    assert.equal(await fs.readFile(path.join(unrelated, 'user-file.txt'), 'utf8'), 'preserve')
    await assert.rejects(fs.stat(path.join(managed, 'active.json')), { code: 'ENOENT' })
    assert.equal((await route(runtime, 'GET', '/runtime/bun/status').handle({})).managed.state, 'not-installed')
  })
})
