/** Signed inert release bytes only; this suite never starts a downloaded executable. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createOptionalWorkbench } from '../product.mjs'
import { createHostWorkbenchLauncher, resolveHostNodeRuntime } from '../host-launcher.mjs'
import { workbenchDependencyRefs } from '../launcher.mjs'
import { LATEST_URL, assetName } from '../source.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const windows = process.platform === 'win32'
async function workspace(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-host-launcher-'))
  const hosts = []
  t.after(async () => {
    for (const host of hosts) await host.close()
    assert.equal(path.dirname(directory).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase())
    assert.ok(path.basename(directory).startsWith('ofm-host-launcher-'))
    await fs.rm(directory, { recursive: true, force: true })
  })
  return { directory, open(managerOptions = {}) {
    const host = createOptionalWorkbench({ dataDir: directory, managerOptions })
    hosts.push(host)
    return host
  } }
}
function signedRelease() {
  const version = 'v9.8.9', platform = `win32-${process.arch}`
  const binary = Buffer.from('Inert signed default-launcher regression fixture; never execute.\n')
  const filename = assetName(platform), base = `https://github.com/yetone/magpie-releases/releases/download/${version}/`
  const sums = Buffer.from(`${digest(binary)}  ${filename}\n`), pair = generateKeyPairSync('ed25519')
  const signature = Buffer.from(sign(null, Buffer.concat([Buffer.from(`magpie release ${version.slice(1)}\n`), sums]), pair.privateKey).toString('base64') + '\n')
  const files = new Map([[filename, binary], ['SHA256SUMS', sums], ['SHA256SUMS.sig', signature]])
  const metadata = { id: 9003, tag_name: version, draft: false, prerelease: false, assets: [...files].map(([name, bytes], index) => ({ id: index + 1, name, size: bytes.length, digest: `sha256:${digest(bytes)}`, browser_download_url: base + name })) }
  return { platform, trustedKeys: [{ id: 'default-launcher-fixture', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }), source: 'Ephemeral regression fixture; never an official release.' }],
    request: async url => {
      const bytes = url === LATEST_URL ? Buffer.from(JSON.stringify(metadata)) : files.get(url.slice(base.length))
      assert.ok(bytes, `unexpected fixture request: ${url}`)
      return new Response(bytes)
    } }
}

test('host runtime resolver inventories only the matching Node and its MIT license', { skip: !windows }, async t => {
  const env = await workspace(t), runtimeRoot = path.join(env.directory, 'runtime'), bin = path.join(runtimeRoot, 'dependencies', 'node', 'bin')
  await fs.mkdir(bin, { recursive: true })
  const executable = path.join(bin, 'node.exe'), licensePath = path.join(runtimeRoot, 'dependencies', 'node', 'LICENSE')
  const nodeBytes = Buffer.concat([Buffer.from('MZ'), Buffer.from('fixture Node bytes; never executed')])
  const license = 'Node.js is licensed for use as follows:\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n'
  await fs.writeFile(executable, nodeBytes)
  await fs.writeFile(licensePath, license)
  await fs.writeFile(path.join(runtimeRoot, 'runtime.json'), JSON.stringify({ platform: process.platform, arch: process.arch, node: '24.21.0' }))
  const node = await resolveHostNodeRuntime({ runtimeRoot })
  assert.equal(node.executable, executable)
  assert.equal(node.sha256, digest(nodeBytes))
  assert.equal(node.version, '24.21.0')
  assert.equal(node.platform, `win32-${process.arch}`)
  assert.equal(node.license.path, licensePath)
  assert.equal(node.license.spdx, 'MIT')
  assert.equal(node.license.kind, 'host-reviewed')
  assert.equal(node.license.source, 'https://raw.githubusercontent.com/nodejs/node/v24.21.0/LICENSE')
  await fs.writeFile(path.join(runtimeRoot, 'runtime.json'), JSON.stringify({ platform: 'linux', arch: process.arch, node: '24.21.0' }))
  await assert.rejects(resolveHostNodeRuntime({ runtimeRoot }), { code: 'MAGPIE_LAUNCHER_PLATFORM_NOT_READY' })
})

test('Windows product supplies a default launcher without preparing helpers during status or download', { skip: !windows, timeout: 30000 }, async t => {
  const env = await workspace(t), options = signedRelease(), host = env.open(options)
  const [first, second] = await Promise.all([host.snapshot(), host.snapshot()])
  assert.equal(first.status.state, 'uninstalled')
  assert.equal(second.readiness.reason, 'MAGPIE_NOT_INSTALLED')
  const checked = await host.dispatch('check', { action: 'download' })
  const installed = await host.dispatch('download', { action: 'download', planId: checked.plan.planId })
  assert.equal(installed.versions[0].signature.state, 'VERIFIED')
  assert.equal(installed.readiness.reason, 'MAGPIE_DISABLED')
  assert.equal(installed.readiness.processRunnable, true)
  assert.equal(installed.readiness.processConnected, false)
  assert.equal((await fs.readdir(path.join(env.directory, 'optional-magpie'))).some(name => name.includes('launcher') || name.includes('helper')), false)
  await host.close()
  const restored = await env.open(options).snapshot()
  assert.equal(restored.readiness.reason, 'MAGPIE_DISABLED')
  assert.equal(restored.status.enabled, false)
})

test('host launcher keeps helper health checks authorized until its session stops', async t => {
  const env = await workspace(t), root = path.join(env.directory, 'optional-magpie'), slot = 'a'.repeat(64)
  const input = { executable: path.join(root, 'versions', slot, 'magpie.exe'), dataDir: path.join(root, 'data', slot), version: 'v1.2.3', platform: `${process.platform}-${process.arch}`, sha256: slot, args: ['web'] }
  const node = { executable: path.join(root, 'node.exe'), version: '24.0.0', platform: `${process.platform}-${process.arch}`, sha256: 'c'.repeat(64), size: 123,
    license: { path: path.join(root, 'LICENSE'), sha256: 'b'.repeat(64), size: 45, spdx: 'MIT', kind: 'host-reviewed', source: 'https://example.invalid/node/LICENSE' } }
  let checkPolicy
  const launcher = createHostWorkbenchLauncher({ directory: path.join(root, 'windows-launcher'),
    resolveRuntime: async () => node,
    createLauncher: async ({ policy, authorize }) => {
      const subject = { packageId: 'ofm-workbench' }, refs = await workbenchDependencyRefs(node), wrapper = refs.wrapper
      const runtime = refs.runtime
      const permissions = ports => ({ process: true, files: 'session', ports, network: [] })
      const helperScope = { dependency: wrapper, permissions: permissions('loopback'), dependencies: [
        { dependency: runtime, permissions: permissions('none'), purpose: 'Host-pinned Node fixture.' },
        { dependency: wrapper, permissions: permissions('loopback'), purpose: 'Host-owned workbench launcher fixture.' },
      ], hostOperations: [] }
      assert.notEqual(runtime.sha256, node.sha256)
      assert.equal(policy(subject, 'use'), true)
      assert.equal(authorize(subject, helperScope), true)
      const replacedRuntime = { ...helperScope, dependencies: helperScope.dependencies.map(row => row.dependency.id === 'ofm-workbench-node' ? { ...row, dependency: { ...row.dependency, sha256: 'e'.repeat(64) } } : row) }
      assert.equal(authorize(subject, replacedRuntime), false)
      assert.equal(authorize({ packageId: 'other-plugin' }, helperScope), false)
      assert.equal(authorize(subject, { ...helperScope, hostOperations: ['network.open'] }), false)
      checkPolicy = () => policy(subject, 'use')
      const checkGrant = () => authorize(subject, helperScope)
      return {
        async start(value) {
          const disclosure = { operation: 'workbench.launch', executable: value.executable, dataDir: value.dataDir, version: value.version, sha256: value.sha256, platform: value.platform, loopback: true, nodeLicense: node.license.kind }
          assert.equal(authorize(subject, disclosure), true)
          assert.equal(authorize(subject, { ...disclosure, executable: 'C:/other.exe' }), false)
          assert.equal(authorize(subject, { ...disclosure, nodeLicense: 'unreviewed' }), false)
          return { async ready() { assert.equal(checkPolicy(), true, 'running helper lost its policy grant'); assert.equal(checkGrant(), true, 'running helper lost its dependency grant'); return { ready: true, owned: true } }, async stop() { return { stopped: true } } }
        },
        async close() {},
      }
    } })
  t.after(() => launcher.close())
  const handle = await launcher.start(input)
  assert.deepEqual(await handle.ready(), { ready: true, owned: true })
  await handle.stop()
  assert.equal(checkPolicy(), false)
})

test('cancelling while host runtime is being resolved does not prepare the helper', async t => {
  const env = await workspace(t), root = path.join(env.directory, 'optional-magpie'), slot = 'b'.repeat(64), controller = new AbortController()
  const input = { executable: path.join(root, 'versions', slot, 'magpie.exe'), dataDir: path.join(root, 'data', slot), version: 'v1.2.3', platform: `${process.platform}-${process.arch}`, sha256: slot, args: ['web'], signal: controller.signal }
  let resolveRuntime, created = 0
  const launcher = createHostWorkbenchLauncher({ directory: path.join(root, 'windows-launcher'),
    resolveRuntime: () => new Promise(resolve => { resolveRuntime = resolve }),
    createLauncher: async () => { created++; return { async start() {}, async close() {} } } })
  t.after(() => launcher.close())
  const starting = launcher.start(input)
  controller.abort()
  const outcome = await Promise.race([starting.then(() => 'STARTED', error => error.code), new Promise(resolve => setTimeout(() => resolve('CANCEL_IGNORED'), 100))])
  resolveRuntime({ version: '24.0.0', license: { kind: 'host-reviewed' } })
  await Promise.allSettled([starting])
  await launcher.close()
  assert.equal(outcome, 'MAGPIE_LAUNCHER_CANCELLED')
  assert.equal(created, 0)
})

test('product leaves an explicitly injected launcher owned by its caller', async t => {
  const env = await workspace(t)
  let closed = 0
  const host = env.open({ launcher: { async start() { throw new Error('unused') }, async close() { closed++ } } })
  await host.snapshot()
  await Promise.all([host.close(), host.close()])
  assert.equal(closed, 0)
})
