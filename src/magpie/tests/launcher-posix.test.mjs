import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createOptionalWorkbench, createWorkbenchLauncher } from '../../plugin-platform/dist/host.mjs'
import { LATEST_URL, OFFICIAL_REPOSITORY, assetName } from '../source.mjs'
import { portsReleased, readProcess } from '../posix-processes.mjs'
import { signalProcess } from '../posix-supervisor.mjs'

const posix = ['darwin', 'linux'].includes(process.platform)
const suite = { skip: !posix, timeout: 40_000 }
const version = 'v9.8.7'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const code = expected => ({ code: expected })
const shell = value => "'" + value.replaceAll("'", "'\"'\"'") + "'"
const fixturePath = fileURLToPath(new URL('./fixtures/posix-workbench.cjs', import.meta.url))

async function eventually(predicate, description, timeout = 12_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await delay(80)
  }
  assert.fail(description)
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) }
  catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error }
}

async function fixture(t, mode = 'tree') {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-magpie-posix-')))
  const dataDir = path.join(directory, 'profile'), supervisorDir = path.join(directory, 'supervisor')
  const executable = path.join(directory, 'magpie-fixture')
  const contents = Buffer.from('#!/bin/sh\nexec ' + [process.execPath, fixturePath, mode].map(shell).join(' ') + ' "$@"\n')
  await fs.writeFile(executable, contents, { mode: 0o500 })
  const cleanup = [], owned = new Map()
  t.after(async () => {
    for (const close of cleanup) await close().catch(() => {})
    // An assertion failure must not leave fixture processes behind. Only
    // signal identities learned from this test's own supervisor ledger.
    for (const row of owned.values()) await signalProcess(row, 'SIGKILL').catch(() => {})
    await fs.rm(directory, { recursive: true, force: true })
  })
  const input = { executable, dataDir, version, platform: process.platform + '-' + process.arch, sha256: digest(contents), args: ['web'] }
  return { directory, dataDir, supervisorDir, input, contents, cleanup, owned,
    readLedger() { return readJson(path.join(supervisorDir, 'posix-processes.json')) },
  }
}

async function start(env, input = env.input) {
  const launcher = await createWorkbenchLauncher({ directory: env.supervisorDir })
  env.cleanup.push(() => launcher.close())
  return launcher.start(input)
}

async function observedTree(env) {
  const branch = await eventually(() => readJson(path.join(env.dataDir, 'fixture-relay.json')), 'the relay fixture must publish both PIDs')
  const record = await eventually(async () => {
    const state = await env.readLedger()
    // Record identities for test teardown even if an assertion below fails.
    for (const row of [state?.root, ...state?.processes ?? []]) if (row) env.owned.set(row.pid, row)
    return state?.phase === 'running' && [branch.relay, branch.grandchild].every(pid => state.processes.some(item => item.pid === pid)) ? state : null
  }, 'the supervisor must register both detached descendants')
  const stat = await fs.stat(path.join(env.supervisorDir, 'posix-processes.json'))
  assert.equal(stat.mode & 0o777, 0o600)
  for (const pid of [branch.relay, branch.grandchild]) {
    const row = record.processes.find(item => item.pid === pid)
    assert.equal(row.pgid, pid)
    assert.equal(row.sid, pid)
    assert.ok(row.start)
    assert.equal((await readProcess(pid)).exited, false)
  }
  return record
}

async function confirmed(env, record) {
  const stopped = await eventually(async () => {
    const state = await env.readLedger()
    return state?.phase === 'stopped' ? state : null
  }, 'cleanup must be confirmed and persisted')
  assert.deepEqual(stopped.processes, [])
  for (const row of [record.root, ...record.processes]) {
    const actual = await readProcess(row.pid)
    assert.ok(!actual || actual.exited || actual.start !== row.start, 'fixture process still alive')
  }
  assert.equal(await portsReleased(record.ports), true)
  return stopped
}

test('verified launch uses an isolated cwd and authenticated loopback; stop cleans both detached descendants', suite, async t => {
  const env = await fixture(t), run = await start(env)
  assert.deepEqual(await run.ready(), { ready: true, owned: true })
  const record = await observedTree(env)
  const connection = run.connection()
  assert.equal(connection.pid, record.root.pid)
  const profile = await readJson(path.join(env.dataDir, 'fixture-root.json'))
  assert.equal(profile.cwd, env.dataDir)
  assert.equal(profile.home, path.join(env.dataDir, 'home'))
  assert.equal(profile.dir, path.join(env.dataDir, 'config', 'magpie'))
  assert.equal((await fs.stat(env.dataDir)).mode & 0o777, 0o700)
  const request = { method: 'GET', path: '/api/settings' }
  assert.equal((await fetch(connection.origin + request.path)).status, 401)
  const headers = connection.headersFor(request)
  assert.equal((await fetch(connection.origin + request.path, { headers })).status, 200)
  assert.equal(JSON.stringify(headers).includes(headers.cookie), false)
  assert.deepEqual(await run.stop(), { stopped: true })
  assert.equal(run.status().state, 'stopped')
  await assert.rejects(run.ready(), code('MAGPIE_LAUNCHER_NOT_READY'))
  assert.throws(() => connection.headersFor(request), code('MAGPIE_LAUNCHER_NOT_READY'))
  await confirmed(env, record)
})

test('the supervisor cleans the relay and grandchild after the host is killed', suite, async t => {
  const env = await fixture(t)
  const host = fork(new URL('./fixtures/posix-host.mjs', import.meta.url), [], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  env.cleanup.push(async () => {
    if (host.exitCode === null && host.signalCode === null) host.kill()
  })
  const hostReady = new Promise((resolve, reject) => {
    host.once('message', resolve)
    host.once('error', reject)
    host.once('exit', () => reject(new Error('the fixture host left before sending readiness')))
  })
  host.send({ directory: env.supervisorDir, input: env.input })
  assert.deepEqual(await hostReady, { ready: true })
  const record = await observedTree(env)
  assert.equal(host.kill('SIGKILL'), true)
  await confirmed(env, record)
})

test('unexpected Magpie exit cleans the surviving relay and grandchild before reporting stopped', suite, async t => {
  const env = await fixture(t), run = await start(env)
  await run.ready()
  const record = await observedTree(env)
  await fs.writeFile(path.join(env.dataDir, 'fixture-exit'), '')
  await confirmed(env, record)
  await eventually(() => run.status().state === 'stopped', 'the host must learn confirmed stop')
  assert.equal(run.status().error, 'MAGPIE_PROCESS_EXITED')
})

test('a replacement supervisor recovers the persisted tree after its predecessor crashes', suite, async t => {
  const env = await fixture(t), run = await start(env)
  await run.ready()
  const record = await observedTree(env)
  assert.equal((await readProcess(record.supervisor.pid)).start, record.supervisor.start)
  await signalProcess(record.supervisor, 'SIGKILL')
  await confirmed(env, record)
  await eventually(() => run.status().state === 'stopped', 'the restarted supervisor must confirm stop to the host')
  assert.deepEqual(await run.stop(), { stopped: true })
})

test('wildcard gateway binding never reaches ready and is cleaned up', suite, async t => {
  const env = await fixture(t, 'wildcard'), run = await start(env)
  await assert.rejects(run.ready(), code('MAGPIE_POSIX_PORT_OWNERSHIP'))
  assert.equal(run.status().owned, false)
  const record = await env.readLedger()
  assert.equal(record.phase, 'stopped')
  await confirmed(env, record)
})

test('a digest mismatch in the private slot cannot execute even a valid local launcher file', suite, async t => {
  const env = await fixture(t, 'loopback')
  const run = await start(env, { ...env.input, sha256: '0'.repeat(64) })
  await assert.rejects(run.ready(), code('MAGPIE_LAUNCHER_DIGEST_MISMATCH'))
  await assert.rejects(fs.stat(path.join(env.dataDir, 'fixture-root.json')), code('ENOENT'))
  assert.equal(run.status().state, 'stopped')
})

test('signal delivery rechecks PID start time and only uses a group signal for a verified group leader', async () => {
  const record = { pid: 8888, start: '4567', pgid: 8888, sid: 8888 }, sent = []
  const send = (pid, signal) => sent.push([pid, signal])
  await signalProcess(record, 'SIGKILL', async () => ({ ...record, start: '4568' }), send)
  await signalProcess(record, 'SIGTERM', async () => ({ ...record, exited: true }), send)
  assert.deepEqual(sent, [])
  await signalProcess(record, 'SIGTERM', async () => ({ ...record, pgid: 7777 }), send)
  await signalProcess(record, 'SIGKILL', async () => record, send)
  assert.deepEqual(sent, [[8888, 'SIGTERM'], [-8888, 'SIGKILL']])
})

function signedFixture(env) {
  const filename = assetName(env.input.platform)
  const prefix = OFFICIAL_REPOSITORY + '/releases/download/' + version + '/'
  const sums = Buffer.from(digest(env.contents) + '  ' + filename + '\n')
  const pair = generateKeyPairSync('ed25519')
  const sig = sign(null, Buffer.concat([Buffer.from('magpie release ' + version.slice(1) + '\n'), sums]), pair.privateKey)
  const files = new Map([[filename, env.contents], ['SHA256SUMS', sums], ['SHA256SUMS.sig', Buffer.from(sig.toString('base64') + '\n')]])
  const assets = [...files].map(([name, bytes], index) => ({
    id: index + 1, name, size: bytes.length, digest: 'sha256:' + digest(bytes), browser_download_url: prefix + name,
  }))
  return {
    trustedKeys: [{ id: 'posix-fixture', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }), source: 'Local launcher fixture' }],
    async request(url) {
      if (url === LATEST_URL) return new Response(JSON.stringify({ id: 1168, tag_name: version, draft: false, prerelease: false, assets }))
      const bytes = files.get(url.slice(prefix.length))
      assert.ok(url.startsWith(prefix) && bytes)
      return new Response(bytes)
    },
  }
}

test('the shared product enables verified bytes and reports unconfirmed stop until both ports are free', suite, async t => {
  const env = await fixture(t, 'loopback')
  const host = createOptionalWorkbench({ dataDir: env.directory, managerOptions: signedFixture(env) })
  env.cleanup.push(() => host.close())
  const { plan } = await host.dispatch('check', { action: 'download' })
  const installed = await host.dispatch('download', { action: 'download', planId: plan.planId })
  assert.equal(installed.readiness.reason, 'MAGPIE_DISABLED')
  assert.equal(installed.readiness.processRunnable, true)
  const enabled = await host.dispatch('enable', { version: plan.planId })
  assert.equal(enabled.readiness.state, 'READY')
  const connection = await host.withConnection(value => value)
  const port = Number(new URL(connection.gatewayOrigin).port)
  // A second address family can reserve the same port. Cleanup must not
  // report the port as free or signal the unrelated process that holds it.
  const unrelated = net.createServer()
  await new Promise((resolve, reject) => {
    unrelated.once('error', reject)
    unrelated.listen({ host: '::1', port, ipv6Only: true }, resolve)
  })
  try {
    await assert.rejects(host.dispatch('disable'), code('MAGPIE_STOP_UNCONFIRMED'))
    const failed = await host.snapshot()
    assert.equal(failed.status.error, 'MAGPIE_STOP_UNCONFIRMED')
    assert.equal(failed.status.ready, false)
    assert.equal(failed.readiness.reason, 'MAGPIE_STOP_UNCONFIRMED')
    assert.equal(unrelated.listening, true)
  } finally { await new Promise(resolve => unrelated.close(resolve)) }
  const stopped = await host.dispatch('disable')
  assert.equal(stopped.status.error, null)
  assert.equal(stopped.status.state, 'installed')
  assert.equal(stopped.readiness.reason, 'MAGPIE_DISABLED')
})
