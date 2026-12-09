import suite from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { randomUUID, generateKeyPairSync, sign } from 'node:crypto'
import { openWorkbenchDownload, openEngineStore, lockRelease, assetName } from '../index.mjs'
import { digest, LATEST_URL, assertRequestUrl } from '../source.mjs'

const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const key = generateKeyPairSync('ed25519')
const trust = [{ id: 'ephemeral-fixture', publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }), source: 'Local ephemeral test key; never an official Magpie key.' }]
const base = 'https://github.com/yetone/magpie-releases/releases/download/'
function release({ version = 'v1.2.3', platform = 'win32-x64', bytes = Buffer.from('OFM inert fixture bytes. This is not executable third-party code.\n'), sums, signatureVersion, signingKey = key.privateKey, withSignature = true, withChecksum = true, id = 123 } = {}) {
  const name = assetName(platform)
  sums ??= Buffer.from(`${digest(bytes)}  ${name}\n`)
  if (typeof sums === 'string') sums = Buffer.from(sums)
  const signature = Buffer.from(sign(null, Buffer.concat([Buffer.from(`magpie release ${(signatureVersion ?? version).slice(1)}\n`), sums]), signingKey).toString('base64') + '\n')
  const files = new Map(), assets = []
  for (const [filename, body] of [[name, bytes], ...(withChecksum ? [['SHA256SUMS', sums]] : []), ...(withSignature ? [['SHA256SUMS.sig', signature]] : [])]) {
    const url = `${base}${version}/${filename}`
    assets.push({ id: id + assets.length + 1, name: filename, size: body.length, digest: `sha256:${digest(body)}`, browser_download_url: url })
    files.set(url, body)
  }
  return { metadata: { id, tag_name: version, draft: false, prerelease: false, assets }, files, bytes, sums, signature, name }
}
async function setup(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-f14-')), routes = new Map(), counts = new Map(), sockets = new Set()
  let current = options.release ?? release()
  const add = rel => { for (const [url, bytes] of rel.files) routes.set(url, { bytes }); current = rel }
  add(current)
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost').searchParams.get('url')
    counts.set(url, (counts.get(url) ?? 0) + 1)
    const route = url === LATEST_URL ? { bytes: Buffer.from(JSON.stringify(current.metadata)) } : routes.get(url)
    if (!route) { res.writeHead(404); res.end(); return }
    if (route.handler) return route.handler(req, res)
    if (route.location) { res.writeHead(302, { location: route.location }); res.end(); return }
    res.writeHead(route.status ?? 200, { 'content-length': route.length ?? route.bytes.length, ...(route.headers ?? {}) })
    if (route.slow) {
      let offset = 0
      const tick = setInterval(() => { if (offset >= route.bytes.length) { clearInterval(tick); res.end() } else { res.write(route.bytes.subarray(offset, offset + 1024)); offset += 1024 } }, 5)
      res.once('close', () => clearInterval(tick))
    } else res.end(route.bytes)
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const request = async (url, config) => {
    const response = await fetch(`${origin}/route?url=${encodeURIComponent(url)}`, { signal: config.signal, redirect: 'manual' })
    return { status: response.status, headers: response.headers, body: response.body, cancel: () => response.body.cancel() }
  }
  const hosts = []
  const open = async config => { const host = await openWorkbenchDownload({ directory, platform: 'win32-x64', request, trustedKeys: trust, ...options.host, ...config }); hosts.push(host); return host }
  t.after(async () => {
    for (const host of hosts) await host.close().catch(() => {})
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
    // mkdtemp absolute path and its intended temp parent are verified before removal.
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(directory).startsWith('ofm-f14-'))
    await fs.rm(directory, { recursive: true, force: true })
  })
  return { directory, routes, counts, add, open, request, origin, release: current }
}
async function install(host, extra = {}) { const plan = await host.check({ action: 'download' }); return { plan, result: await host.download({ action: 'download', planId: plan.planId, ...extra }) } }
function processLauncher(t) {
  const processes = [], calls = []
  t.after(async () => { for (const child of processes) if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit').catch(() => {}) } })
  return { calls, processes, async start(input) {
    calls.push(input)
    const nonce = randomUUID(), child = fork(fixture('process.mjs'), [nonce], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
    processes.push(child)
    const boot = once(child, 'message').then(([value]) => value)
    let ready = false
    return {
      async ready({ signal }) {
        const info = await boot
        assert.equal(info.pid, child.pid)
        const response = await fetch(`http://127.0.0.1:${info.port}/ready`, { signal, headers: { authorization: `Bearer ${nonce}` } })
        const data = await response.json()
        ready = response.ok && data.nonce === nonce && data.pid === child.pid && child.exitCode === null && child.signalCode === null
        return { ready, owned: true }
      },
      status() { return { state: ready && child.exitCode === null && child.signalCode === null ? 'ready' : 'stopped', owned: true } },
      async stop() {
        ready = false
        if (child.exitCode === null && child.signalCode === null) { const exit = once(child, 'exit'); child.send('stop'); await exit }
        return { stopped: true }
      },
    }
  } }
}

await suite('workbench download and lifecycle mechanisms', { concurrency: 4, timeout: 110000 }, async context => {
const cases = []
const test = (name, fn) => { cases.push(context.test(name, fn)) }

test('open, status, readiness, absent download action do not access network or execute', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher })
  assert.equal(host.status().state, 'uninstalled')
  assert.equal((await host.readiness()).reason, 'MAGPIE_NOT_INSTALLED')
  await assert.rejects(host.check(), { code: 'MAGPIE_EXPLICIT_DOWNLOAD_REQUIRED' })
  await assert.rejects(host.download(), { code: 'MAGPIE_EXPLICIT_DOWNLOAD_REQUIRED' })
  await assert.rejects(host.enable(), { code: 'MAGPIE_NOT_INSTALLED' })
  assert.equal(env.counts.size, 0); assert.equal(launcher.calls.length, 0)
})
test('six supported desktop CLI platform names select direct official bytes only', () => {
  for (const platform of ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']) {
    const rel = release({ platform }); const plan = lockRelease(rel.metadata, { platform })
    assert.equal(plan.asset.name, rel.name); assert.equal(plan.platform, platform)
  }
  assert.throws(() => assetName('android-arm64'), { code: 'MAGPIE_PLATFORM_UNAVAILABLE' })
  assert.throws(() => assetName('linux-ia32'), { code: 'MAGPIE_PLATFORM_UNAVAILABLE' })
})
test('local HTTP streaming verifies digest and official-format Ed25519; download never starts', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher }), progress = []
  const { plan, result } = await install(host, { onProgress: row => progress.push(row) })
  assert.equal(result.signature.state, 'VERIFIED'); assert.equal(result.signature.keyId, 'ephemeral-fixture')
  assert.equal(result.readiness, 'READY_BYTES_ONLY'); assert.equal(launcher.calls.length, 0)
  assert.equal(env.counts.get(LATEST_URL), 1); assert.equal(progress.at(-1).downloaded, plan.asset.size)
  assert.equal((await host.listVersions()).length, 1); assert.equal((await host.readiness()).processConnected, false)
  assert.equal(JSON.stringify(host.status()).includes(env.directory), false)
})
test('no trusted key installs checked bytes but blocks enable; no launcher blocks enable', async t => {
  const env = await setup(t), host = await env.open({ trustedKeys: [] })
  const { result } = await install(host)
  assert.equal(result.signature.reason, 'MAGPIE_SIGNATURE_TRUST_MISSING')
  await assert.rejects(host.enable(), { code: 'MAGPIE_SIGNATURE_TRUST_MISSING' })
  assert.equal((await host.readiness()).state, 'READY_BYTES_ONLY')
  await host.close()
  const trusted = await env.open()
  await assert.rejects(trusted.enable(), { code: 'MAGPIE_LAUNCHER_MISSING' })
  assert.equal((await trusted.readiness()).signature.state, 'VERIFIED')
})
test('actual owned local fixture process must answer readiness; disable stops it immediately', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher })
  const { plan } = await install(host)
  const ready = await host.enable()
  assert.equal(ready.state, 'READY'); assert.equal(host.status().ready, true)
  assert.equal(launcher.calls[0].version, plan.tag)
  assert.equal(path.isAbsolute(launcher.calls[0].executable), true)
  assert.equal(path.relative(env.directory, launcher.calls[0].executable).startsWith('..'), false)
  assert.deepEqual(launcher.calls[0].args, ['web'])
  const stopping = host.disable()
  assert.equal(host.status().ready, false)
  await stopping
  assert.ok(launcher.processes[0].exitCode !== null)
  assert.equal((await host.readiness()).processConnected, false)
})
test('reopen retains installed versions and private data but never relaunches', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher })
  await install(host); await host.enable(); await fs.writeFile(path.join(launcher.calls[0].dataDir, 'fixture-config.json'), '{"owned":"fixture"}')
  await host.close(); const before = [...env.counts]
  const restored = await env.open({ launcher })
  assert.equal(restored.status().enabled, false); assert.equal(restored.status().ready, false)
  assert.equal((await restored.listVersions()).length, 1)
  assert.equal(await fs.readFile(path.join(launcher.calls[0].dataDir, 'fixture-config.json'), 'utf8'), '{"owned":"fixture"}')
  assert.deepEqual([...env.counts], before); assert.equal(launcher.calls.length, 1)
})
test('second owner is rejected, and released owner can reopen', async t => {
  const env = await setup(t), host = await env.open()
  await assert.rejects(env.open(), { code: 'MAGPIE_STORE_LOCKED' })
  await host.close(); const next = await env.open(); assert.equal(next.status().installed, 0)
})
test('retry pins initial tag/id/hash when latest changes and never mixes new files', async t => {
  const env = await setup(t), host = await env.open(), plan = await host.check({ action: 'download' })
  const url = plan.asset.url, route = env.routes.get(url)
  env.routes.set(url, { ...route, status: 503 })
  await assert.rejects(host.download({ action: 'download', planId: plan.planId }), { code: 'MAGPIE_HTTP_FAILED' })
  env.routes.set(url, route); env.add(release({ version: 'v1.2.4', id: 200, bytes: Buffer.from('new version') }))
  const result = await host.retry({ action: 'download', planId: plan.planId })
  assert.equal(result.version, 'v1.2.3'); assert.equal(env.counts.get(LATEST_URL), 1)
  assert.equal(env.counts.get(env.release.metadata.assets[0].browser_download_url), 2)
})
test('cancel removes partial stage, does not activate, and permits retry', async t => {
  const rel = release({ bytes: Buffer.alloc(32768, 52) }), env = await setup(t, { release: rel }), host = await env.open()
  env.routes.get(rel.metadata.assets[0].browser_download_url).slow = true
  const plan = await host.check({ action: 'download' })
  const pending = host.download({ action: 'download', planId: plan.planId, onProgress: row => { if (row.downloaded) host.cancel() } })
  await assert.rejects(pending, { code: 'MAGPIE_CANCELLED' })
  assert.equal(host.status().active, null); assert.equal((await host.listVersions()).length, 0)
  assert.deepEqual(await fs.readdir(path.join(env.directory, 'staging')), [])
  env.routes.get(rel.metadata.assets[0].browser_download_url).slow = false
  assert.equal((await host.retry({ action: 'download', planId: plan.planId })).bytesReady, true)
})
test('caller cancellation, busy actions, bounded timeout and ignored source are handled', async t => {
  const env = await setup(t), controller = new AbortController()
  const host = await env.open({ request: async () => new Promise(() => {}) })
  const pending = host.check({ action: 'download', signal: controller.signal })
  await assert.rejects(host.check({ action: 'download' }), { code: 'MAGPIE_BUSY' })
  controller.abort(); await assert.rejects(pending, { code: 'MAGPIE_CANCELLED' })
  await assert.rejects(host.check({ action: 'download', timeoutMs: 30 }), { code: 'MAGPIE_CANCELLED' })
})
test('corrupted downloaded checksum cannot be promoted', async t => {
  const env = await setup(t), host = await env.open(), plan = await host.check({ action: 'download' })
  env.routes.get(plan.asset.url).bytes = Buffer.alloc(plan.asset.size, 99)
  await assert.rejects(host.download({ action: 'download', planId: plan.planId }), { code: 'MAGPIE_CHECKSUM_MISMATCH' })
  assert.equal(host.status().installed, 0); assert.deepEqual(await fs.readdir(path.join(env.directory, 'versions')), [])
})
test('short, oversized and dishonest content lengths reject without an installed slot', async t => {
  const env = await setup(t), host = await env.open(), plan = await host.check({ action: 'download' }), url = plan.asset.url
  env.routes.set(url, { bytes: Buffer.alloc(plan.asset.size - 1) })
  await assert.rejects(host.download({ action: 'download', planId: plan.planId }), { code: 'MAGPIE_SIZE_MISMATCH' })
  env.routes.set(url, { bytes: Buffer.alloc(plan.asset.size + 1) })
  await assert.rejects(host.retry({ action: 'download', planId: plan.planId }), { code: 'MAGPIE_SIZE_MISMATCH' })
  env.routes.set(url, { handler: (req, res) => { res.writeHead(200); res.end(Buffer.alloc(plan.asset.size + 1)) } })
  await assert.rejects(host.retry({ action: 'download', planId: plan.planId }), { code: 'MAGPIE_SIZE_MISMATCH' })
  assert.equal(host.status().installed, 0)
})
test('wrong key and cross-version signature fail before executable download', async t => {
  const env = await setup(t), wrong = generateKeyPairSync('ed25519'), host = await env.open({ trustedKeys: [{ ...trust[0], publicKey: wrong.publicKey.export({ type: 'spki', format: 'pem' }) }] })
  const plan = await host.check({ action: 'download' })
  await assert.rejects(host.download({ action: 'download', planId: plan.planId }), { code: 'MAGPIE_SIGNATURE_INVALID' })
  assert.equal(env.counts.has(plan.asset.url), false); await host.close()
  env.add(release({ version: 'v1.2.4', signatureVersion: 'v1.2.3', id: 200 }))
  const next = await env.open(), other = await next.check({ action: 'download' })
  await assert.rejects(next.download({ action: 'download', planId: other.planId }), { code: 'MAGPIE_SIGNATURE_INVALID' })
  assert.equal(env.counts.has(other.asset.url), false)
})
test('duplicate, path-bearing, platform-mismatched and conflicting checksum entries reject', async t => {
  const bytes = Buffer.from('checksum target'), name = assetName('win32-x64'), hash = digest(bytes)
  for (const sums of [`${hash}  ${name}\n${hash}  ${name}\n`, `${hash}  ../${name}\n`, `${hash}  magpie-cli-linux-amd64\n`, `${'0'.repeat(64)}  ${name}\n`]) {
    const rel = release({ bytes, sums }), env = await setup(t, { release: rel }), host = await env.open()
    const plan = await host.check({ action: 'download' })
    await assert.rejects(host.download({ action: 'download', planId: plan.planId }), error => ['MAGPIE_CHECKSUM_INVALID', 'MAGPIE_CHECKSUM_MISMATCH'].includes(error.code))
    assert.equal(env.counts.has(plan.asset.url), false)
  }
})
test('missing signature and missing checksum remain bytes-only, never trusted', async t => {
  for (const configuration of [{ withSignature: false }, { withSignature: false, withChecksum: false }]) {
    const env = await setup(t, { release: release(configuration) }), host = await env.open()
    const { result } = await install(host)
    assert.equal(result.signature.reason, 'MAGPIE_SIGNATURE_MISSING')
    await assert.rejects(host.enable(), { code: 'MAGPIE_SIGNATURE_MISSING' })
  }
})
test('every redirect hop enforces exact HTTPS official CDN origins and bound path', async t => {
  const env = await setup(t), host = await env.open(), plan = await host.check({ action: 'download' })
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/fixture/file?token=opaque'
  env.routes.set(plan.asset.url, { location: cdn }); env.routes.set(cdn, { bytes: env.release.bytes })
  assert.equal((await host.download({ action: 'download', planId: plan.planId })).bytesReady, true)
  assert.equal(env.counts.get(cdn), 1)
  for (const url of ['http://release-assets.githubusercontent.com/github-production-release-asset/a', 'https://release-assets.githubusercontent.com.evil.test/github-production-release-asset/a', 'https://release-assets.githubusercontent.com:8443/github-production-release-asset/a', 'https://x:y@release-assets.githubusercontent.com/github-production-release-asset/a', 'https://api.github.com/anything', 'https://release-assets.githubusercontent.com/wrong/a', 'file:///C:/engine.exe']) {
    assert.throws(() => assertRequestUrl(url, { initial: plan.asset.url, redirects: 1 }), error => error.code?.startsWith('MAGPIE_'))
  }
})
test('redirect off official CDN and metadata redirects fail without contacting denied URL', async t => {
  const env = await setup(t), host = await env.open(), plan = await host.check({ action: 'download' }), denied = 'https://evil.test/engine'
  env.routes.set(plan.asset.url, { location: denied })
  await assert.rejects(host.download({ action: 'download', planId: plan.planId }), { code: 'MAGPIE_REDIRECT_DENIED' })
  assert.equal(env.counts.has(denied), false)
  const redirectHost = await (async () => { await host.close(); return env.open({ request: async () => ({ status: 302, headers: { location: LATEST_URL }, cancel() {} }) }) })()
  await assert.rejects(redirectHost.check({ action: 'download' }), { code: 'MAGPIE_REDIRECT_DENIED' })
})
test('stable exact canonical tag, unique identity, API digest and selected platform are mandatory', () => {
  const original = release().metadata
  for (const change of [row => { row.draft = true }, row => { row.prerelease = true }, row => { row.tag_name = '1.2.3' }, row => { row.tag_name = 'v01.2.3' }, row => { row.tag_name = 'v1.2.3-beta' }, row => { row.assets.push(row.assets[0]) }, row => { row.assets[0].digest = null }, row => { row.assets[0].browser_download_url = 'https://evil.test/engine' }, row => { row.assets[0].name = 'magpie-windows-amd64.exe' }]) {
    const modified = structuredClone(original); change(modified)
    assert.throws(() => lockRelease(modified, { platform: 'win32-x64' }), error => error.code?.startsWith('MAGPIE_'))
  }
})
test('bounded metadata, configured binary quota, encoding and missing plans reject', async t => {
  await assert.rejects(openWorkbenchDownload({ maxBytes: 256 * 1024 * 1024 + 1 }), { code: 'MAGPIE_INVALID_INPUT' })
  const env = await setup(t), host = await env.open({ maxBytes: 8 })
  await assert.rejects(host.check({ action: 'download' }), { code: 'MAGPIE_ASSET_INVALID' })
  await host.close(); const next = await env.open()
  await assert.rejects(next.download({ action: 'download', planId: 'missing' }), { code: 'MAGPIE_PLAN_UNAVAILABLE' })
  const plan = await next.check({ action: 'download' })
  env.routes.get(plan.asset.url).headers = { 'content-encoding': 'gzip' }
  await assert.rejects(next.download({ action: 'download', planId: plan.planId }), error => ['MAGPIE_ENCODING_INVALID', 'MAGPIE_FAILED'].includes(error.code))
})
test('version slots atomically update actual launcher path and rollback prior bytes/data', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher })
  const first = await install(host); await host.enable()
  const firstPath = launcher.calls.at(-1).executable, firstData = launcher.calls.at(-1).dataDir
  await fs.writeFile(path.join(firstData, 'fixture-state'), 'old version state')
  env.add(release({ version: 'v1.2.4', id: 200, bytes: Buffer.from('new locked code') }))
  const plan = await host.check({ action: 'download' })
  await host.update({ action: 'download', planId: plan.planId })
  assert.equal(host.status().active, first.plan.planId); assert.equal(host.status().ready, true)
  await host.enable({ version: plan.tag })
  assert.equal(host.status().active, plan.planId); assert.equal(host.status().previous, first.plan.planId)
  assert.notEqual(launcher.calls.at(-1).executable, firstPath)
  assert.notEqual(launcher.calls.at(-1).dataDir, firstData)
  await host.rollback()
  assert.equal(host.status().active, first.plan.planId); assert.equal(launcher.calls.at(-1).executable, firstPath)
  assert.equal(await fs.readFile(path.join(launcher.calls.at(-1).dataDir, 'fixture-state'), 'utf8'), 'old version state')
  assert.equal(digest(await fs.readFile(firstPath)), first.plan.asset.sha256)
})
test('launch failure and failed readiness do not change active slot or report ready', async t => {
  const env = await setup(t), real = processLauncher(t)
  const launcher = { async start(input) { if (input.version === 'v1.2.3') return real.start(input); return { ready: async () => ({ ready: false, owned: true }), stop: async () => ({ stopped: true }), status: () => ({ state: 'stopped', owned: true }) } } }
  const host = await env.open({ launcher }), first = await install(host)
  await host.enable(); env.add(release({ version: 'v1.2.4', id: 200, bytes: Buffer.from('bad readiness') })); await install(host)
  await assert.rejects(host.enable({ version: 'v1.2.4' }), { code: 'MAGPIE_NOT_READY' })
  assert.equal(host.status().active, first.plan.planId); assert.equal(host.status().ready, false); assert.equal(host.status().enabled, false)
  await host.enable({ version: 'v1.2.3' }); assert.equal(host.status().ready, true)
})
test('crashed runtime loses readiness and may only restart explicitly', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher })
  await install(host); await host.enable()
  const child = launcher.processes[0], exited = once(child, 'exit'); child.kill(); await exited
  assert.equal(host.status().ready, false); assert.equal(host.status().state, 'process-exited'); assert.equal(host.status().error, 'MAGPIE_PROCESS_EXITED')
  assert.equal((await host.readiness()).processConnected, false); assert.equal((await host.readiness()).reason, 'MAGPIE_PROCESS_EXITED')
  assert.equal(launcher.calls.length, 1)
  await host.enable(); assert.equal(launcher.calls.length, 2); assert.equal(host.status().ready, true)
})
test('remove invalidates readiness, retains data by default, and explicit purge removes it', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher })
  const first = await install(host); await host.enable()
  const data = launcher.calls.at(-1).dataDir; await fs.writeFile(path.join(data, 'saved'), 'retained')
  const removal = host.remove(); assert.equal(host.status().ready, false)
  assert.equal((await removal).dataRetained, true); assert.equal((await host.readiness()).reason, 'MAGPIE_NOT_INSTALLED')
  assert.equal(await fs.readFile(path.join(data, 'saved'), 'utf8'), 'retained')
  await host.download({ action: 'download', planId: first.plan.planId }); await host.enable()
  assert.equal(await fs.readFile(path.join(launcher.calls.at(-1).dataDir, 'saved'), 'utf8'), 'retained')
  assert.equal((await host.remove({ purgeData: true })).dataRetained, false)
  await assert.rejects(fs.stat(data), { code: 'ENOENT' }); await host.close()
  const reopened = await env.open(); assert.equal(reopened.status().installed, 0)
})
test('tampered installed executable, signature and extra files lose readiness before launch', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher }), first = await install(host)
  const slot = path.join(env.directory, 'versions', first.plan.planId), executable = path.join(slot, 'magpie.exe')
  await fs.writeFile(executable, Buffer.alloc(first.plan.asset.size, 0))
  assert.equal((await host.readiness()).reason, 'MAGPIE_CHECKSUM_MISMATCH')
  await assert.rejects(host.enable(), { code: 'MAGPIE_CHECKSUM_MISMATCH' }); assert.equal(launcher.calls.length, 0)
  await fs.writeFile(executable, env.release.bytes)
  await fs.writeFile(path.join(slot, 'SHA256SUMS.sig'), Buffer.alloc(first.plan.signature.size, 1))
  assert.equal((await host.readiness()).reason, 'MAGPIE_CHECKSUM_MISMATCH')
  await fs.writeFile(path.join(slot, 'SHA256SUMS.sig'), env.release.signature)
  await fs.writeFile(path.join(slot, 'unlocked'), 'x')
  assert.equal((await host.readiness()).reason, 'MAGPIE_STORE_CORRUPT')
})
test('version conflicts, store limits and detached public plans cannot mutate host lock', async t => {
  const env = await setup(t), host = await env.open({ maxVersions: 1 }), first = await install(host)
  first.plan.asset.url = 'https://evil.test/engine'
  assert.equal((await host.download({ action: 'download', planId: first.plan.planId })).bytesReady, true)
  env.add(release({ version: 'v1.2.3', id: 200, bytes: Buffer.from('same version substituted') }))
  const conflict = await host.check({ action: 'download' })
  await assert.rejects(host.download({ action: 'download', planId: conflict.planId }), { code: 'MAGPIE_VERSION_CONFLICT' })
  env.add(release({ version: 'v1.2.4', id: 300, bytes: Buffer.from('second') }))
  const second = await host.check({ action: 'download' })
  await assert.rejects(host.download({ action: 'download', planId: second.planId }), { code: 'MAGPIE_STORE_LIMIT' })
})
test('actual process death during local HTTP download recovers old installed slot without replay', async t => {
  const env = await setup(t), initial = await env.open(), first = await install(initial); await initial.close()
  const next = release({ version: 'v1.2.4', id: 200, bytes: Buffer.alloc(32768, 1) }); env.add(next)
  const assetUrl = next.metadata.assets[0].browser_download_url
  env.routes.set(assetUrl, { handler(req, res) { res.writeHead(200, { 'content-length': next.bytes.length }); res.write(next.bytes.subarray(0, 1024)) } })
  const child = fork(fixture('crash-download.mjs'), [env.directory, env.origin], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true })
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk })
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit').catch(() => {}) } })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`crash fixture did not reach bytes: ${stderr}`)), 10000)
    child.on('message', row => { if (row.event === 'bytes') { clearTimeout(timer); resolve() } })
    child.once('exit', () => { clearTimeout(timer); reject(new Error(`early fixture exit: ${stderr}`)) })
  })
  const exit = once(child, 'exit'); child.kill(); await exit
  const before = [...env.counts], recovered = await env.open()
  assert.deepEqual([...env.counts], before)
  assert.equal(recovered.status().error, 'MAGPIE_RECOVERY_INTERRUPTED')
  assert.deepEqual(await fs.readdir(path.join(env.directory, 'staging')), [])
  assert.equal((await recovered.listVersions()).length, 1); assert.equal((await recovered.listVersions())[0].id, first.plan.planId)
})
test('stale activation journal restores stopped prior selection and never executes', async t => {
  const env = await setup(t), host = await env.open(), first = await install(host); await host.close()
  const store = await openEngineStore({ directory: env.directory })
  await store.beginActivation(first.plan.planId); await store.close()
  const launcher = processLauncher(t), restored = await env.open({ launcher })
  assert.equal(restored.status().ready, false); assert.equal(restored.status().active, null)
  assert.equal(restored.status().error, 'MAGPIE_RECOVERY_INTERRUPTED'); assert.equal(launcher.calls.length, 0)
})
test('close is terminal, cancels pending network, and stops owned local process', async t => {
  const env = await setup(t), launcher = processLauncher(t), host = await env.open({ launcher })
  await install(host); await host.enable(); await host.close(); await host.close()
  assert.equal(host.status().state, 'closed'); assert.equal(host.status().ready, false)
  await assert.rejects(host.check({ action: 'download' }), { code: 'MAGPIE_CLOSED' })
  assert.ok(launcher.processes[0].exitCode !== null)
  const pendingHost = await env.open({ request: async () => new Promise(() => {}) }), pending = pendingHost.check({ action: 'download' })
  const failure = assert.rejects(pending, { code: 'MAGPIE_CANCELLED' })
  await pendingHost.close(); await failure
})
test('failed stop keeps private ownership handle for retry and never claims readiness', async t => {
  const env = await setup(t), real = processLauncher(t); let stopAttempts = 0
  const launcher = { async start(input) { const handle = await real.start(input); return { ...handle, async stop() { if (++stopAttempts === 1) return { stopped: false }; return handle.stop() } } } }
  const host = await env.open({ launcher }); await install(host); await host.enable()
  await assert.rejects(host.disable(), { code: 'MAGPIE_STOP_FAILED' })
  assert.equal(host.status().ready, false); assert.equal((await host.readiness()).processConnected, false)
  await host.disable(); assert.equal(stopAttempts, 2); assert.ok(real.processes[0].exitCode !== null)
})
test('failed readiness retains an unconfirmed stop handle and never selects new slot', async t => {
  const env = await setup(t); let attempts = 0
  const launcher = { async start() { return { async ready() { return { ready: false, owned: true } }, status() { return { state: 'starting', owned: true } }, async stop() { return { stopped: ++attempts > 1 } } } } }
  const host = await env.open({ launcher }); await install(host)
  await assert.rejects(host.enable(), { code: 'MAGPIE_STOP_FAILED' })
  assert.equal(host.status().active, null); assert.equal(host.status().ready, false)
  await host.disable(); assert.equal(attempts, 2)
})
test('bounded readiness cancels pending launcher and stops a late start result', async t => {
  const env = await setup(t); let resolveStart, stopped = 0
  const host = await env.open({ readyTimeoutMs: 30, launcher: { start: () => new Promise(resolve => { resolveStart = resolve }) } })
  await install(host)
  await assert.rejects(host.enable(), error => ['MAGPIE_CANCELLED', 'MAGPIE_LAUNCH_FAILED'].includes(error.code))
  resolveStart({ stop: async () => { stopped++; return { stopped: true } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(stopped, 1); assert.equal(host.status().ready, false); assert.equal(host.status().active, null)
})
test('hard-linked installed payload and malformed persisted selection fail closed', async t => {
  const env = await setup(t), host = await env.open(), { plan } = await install(host)
  const executable = path.join(env.directory, 'versions', plan.planId, 'magpie.exe'), alias = path.join(env.directory, 'same-payload')
  await fs.link(executable, alias)
  assert.equal((await host.readiness()).state, 'NOT_READY')
  await fs.unlink(alias); await host.close()
  const stateFile = path.join(env.directory, 'state.json'), state = JSON.parse(await fs.readFile(stateFile, 'utf8'))
  state.active = '../escape'; await fs.writeFile(stateFile, JSON.stringify(state))
  await assert.rejects(env.open(), { code: 'MAGPIE_STORE_CORRUPT' })
})
test('concurrent disable calls share one stop and cannot race a new enable', async t => {
  const env = await setup(t); let ready = true, stops = 0, releaseStop
  const launcher = { async start() { return { async ready() { return { ready, owned: true } }, status() { return { state: ready ? 'ready' : 'stopped', owned: true } }, stop() { stops++; return new Promise(resolve => { releaseStop = () => { ready = false; resolve({ stopped: true }) } }) } } } }
  const host = await env.open({ launcher }); await install(host); await host.enable()
  const first = host.disable(), second = host.disable()
  assert.equal(first, second); assert.equal(host.status().ready, false)
  await assert.rejects(host.enable(), { code: 'MAGPIE_BUSY' })
  await new Promise(resolve => setImmediate(resolve)); assert.equal(stops, 1)
  releaseStop(); await first; assert.equal(host.status().ready, false)
})
test('unconfirmed close keeps store ownership and permits a later confirmed close', async t => {
  const env = await setup(t); let stops = 0
  const launcher = { async start() { return { async ready() { return { ready: true, owned: true } }, status() { return { state: 'ready', owned: true } }, async stop() { return { stopped: ++stops > 1 } } } } }
  const host = await env.open({ launcher }); await install(host); await host.enable()
  await assert.rejects(host.close(), { code: 'MAGPIE_STOP_FAILED' })
  assert.equal(host.status().ready, false)
  await assert.rejects(env.open(), { code: 'MAGPIE_STORE_LOCKED' })
  await host.close(); assert.equal(stops, 2)
  const next = await env.open(); assert.equal(next.status().ready, false)
})

await Promise.all(cases)
})
