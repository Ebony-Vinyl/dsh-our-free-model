import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import { execFileSync, fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { openHelperManager } from '../index.mjs'
import { protectDirectory, windowsSystem } from '../filesystem.mjs'
import { compileLock, computeDependencyDigest } from '../lock.mjs'
import { fixtureLock, assetLock, finalize } from './fixture-lock.mjs'
import { openAuthAuthority } from '../../auth/index.mjs'
import { createWindowsAdministratorCheck, hasWindowsAdministratorGroup, isPrivateWindowsAcl } from '../../windows-private-acl.mjs'
import { allow, TEST_ADMINISTRATORS_SID, TEST_STRANGER_SID, TEST_SYSTEM_SID, TEST_USER_SID, withWindowsAclStub } from '../../tests/fixtures/windows-private-acl-fixture.mjs'

const defer = () => { let resolve; const promise = new Promise(a => { resolve = a }); return { promise, resolve } }
const code = expected => error => { assert.equal(error.code, expected); return true }
const any = allowed => error => { assert.ok(allowed.includes(error.code)); return true }
const accountRef = { packageId: 'fixture-package', providerId: 'fixture-provider', accountId: 'fixture-account' }
const request = (ref, overrides = {}) => ({ dependency: ref, packageId: 'fixture-package', sessionId: randomUUID(), permissions: { helpers: [ref.id], storage: true, network: [] }, ...overrides })
async function setup(t, spec = fixtureLock(), options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-f24-fixture-'))
  let manager
  t.after(async () => {
    await manager?.close().catch(() => {})
    assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith('ofm-f24-fixture-'))
    await fs.rm(directory, { recursive: true, force: true })
  })
  manager = await openHelperManager({ directory, lock: spec.lock, policy: () => true, authorize: () => true, ...options })
  return { directory, spec, get m() { return manager }, async restart(extra = {}) { await manager.close(); manager = await openHelperManager({ directory, lock: spec.lock, policy: () => true, authorize: () => true, ...options, ...extra }); return manager } }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
async function gone(pids, maxMs = 6000) {
  const deadline = Date.now() + maxMs
  while (pids.some(alive) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 40))
  assert.ok(pids.every(pid => !alive(pid)), 'owned fixture processes must exit')
}

describe('Windows private directory ACL validation', () => {
  const userSid = TEST_USER_SID
  const administratorsSid = TEST_ADMINISTRATORS_SID
  const systemSid = TEST_SYSTEM_SID

  test('parses only an exact Administrators SID from whoami /groups CSV', () => {
    assert.equal(hasWindowsAdministratorGroup('"管理员,本机","别名","S-1-5-32-544","已启用的组"'), true)
    assert.equal(hasWindowsAdministratorGroup('"incomplete","Alias","S-1-5-32-544"'), false)
    assert.equal(hasWindowsAdministratorGroup('"broken","Alias","S-1-5-32-544","unterminated'), false)
    assert.equal(hasWindowsAdministratorGroup('"BUILTIN\\Administrators","Alias","S-1-5-32-544","Enabled group"\n'), true)
    assert.equal(hasWindowsAdministratorGroup('"BUILTIN\\Users","Alias","S-1-5-32-545","Enabled group"\n'), false)
    assert.equal(hasWindowsAdministratorGroup('"S-1-5-32-544","Alias","S-1-5-32-545","Enabled group"\n'), false)
  })

  test('administrator membership retries after a transient whoami failure', async () => {
    let calls = 0
    const check = createWindowsAdministratorCheck({
      whoami: 'whoami.exe',
      options: {},
      async execute() {
        calls += 1
        if (calls === 1) throw Object.assign(new Error('transient timeout'), { code: 'ETIMEDOUT' })
        return { stdout: '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Enabled group"\n' }
      },
    })
    assert.equal(await check(), false)
    assert.equal(await check(), true)
    assert.equal(calls, 2)
  })

  test('accepts Administrators ownership without permitting access by the group', () => {
    assert.equal(isPrivateWindowsAcl({ owner: administratorsSid, rules: [allow(administratorsSid), allow(systemSid)] }, userSid, true), false)
    assert.equal(isPrivateWindowsAcl({ owner: administratorsSid, rules: [allow(userSid), allow(administratorsSid), allow(systemSid)] }, userSid, true), false)
    assert.equal(isPrivateWindowsAcl({ owner: administratorsSid, rules: [allow(userSid), allow(systemSid)] }, userSid, true), true)
  })

  test('accepts a current-user-owned directory with only current user and SYSTEM Allows', () => {
    assert.equal(isPrivateWindowsAcl({ owner: userSid, rules: [allow(userSid), allow(systemSid)] }, userSid, false), true)
  })

  test('rejects an Administrators-owned directory when the current user is not in the group', () => {
    assert.equal(isPrivateWindowsAcl({ owner: administratorsSid, rules: [allow(administratorsSid), allow(systemSid)] }, userSid, false), false)
    assert.equal(isPrivateWindowsAcl({ owner: administratorsSid, rules: [allow(userSid), allow(systemSid)] }, userSid, false), false)
  })

  test('rejects third-party ACEs on an Administrators-owned private directory', () => {
    for (const foreign of ['S-1-1-0', 'S-1-5-32-545', 'S-1-5-21-444444444-555555555-666666666-1002']) {
      assert.equal(isPrivateWindowsAcl({ owner: administratorsSid, rules: [allow(userSid), allow(systemSid), allow(foreign)] }, userSid, true), false)
    }
  })

  test('rejects unfamiliar owners, owner-mismatched group ACEs, Deny and malformed rules', () => {
    const stranger = TEST_STRANGER_SID
    assert.equal(isPrivateWindowsAcl({ owner: stranger, rules: [allow(stranger), allow(systemSid)] }, userSid, true), false)
    assert.equal(isPrivateWindowsAcl({ owner: userSid, rules: [allow(userSid), allow(systemSid), allow(administratorsSid)] }, userSid, true), false)
    assert.equal(isPrivateWindowsAcl({ owner: userSid, rules: [allow(administratorsSid), allow(systemSid)] }, userSid, true), false)
    assert.equal(isPrivateWindowsAcl({ owner: userSid, rules: [allow(userSid), allow(systemSid), { sid: 'S-1-1-0', type: 'Deny' }] }, userSid, false), false)
    assert.equal(isPrivateWindowsAcl({ owner: userSid, rules: [allow(systemSid)] }, userSid, false), false)
    assert.equal(isPrivateWindowsAcl({ owner: userSid, rules: [] }, userSid, false), false)
    assert.equal(isPrivateWindowsAcl({ owner: userSid, rules: null }, userSid, false), false)
  })

  test('real Windows protectDirectory keeps a private DACL and rejects an explicit third-party ACE', { skip: process.platform !== 'win32', timeout: 60_000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-helper-acl-'))
    const directory = path.join(root, 'private')
    t.after(async () => {
      assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('ofm-helper-acl-'))
      await fs.rm(root, { recursive: true, force: true })
    })
    await assert.rejects(fs.lstat(directory), { code: 'ENOENT' })
    assert.equal(await protectDirectory(directory), await fs.realpath(directory))
    execFileSync(windowsSystem('icacls.exe'), [directory, '/grant', '*S-1-1-0:(OI)(CI)R'], { windowsHide: true })
    await assert.rejects(protectDirectory(directory), code('HELPER_STORAGE_UNSAFE'))
  })

  test('new private root gets a protected DACL at creation; existing rules are still verified', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-helper-create-acl-'))
    const directory = path.join(root, 'fresh')
    t.after(async () => {
      assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('ofm-helper-create-acl-'))
      await fs.rm(root, { recursive: true, force: true })
    })
    const accepted = { owner: userSid, rules: [allow(userSid), allow(systemSid)], protected: true }
    const refused = { ...accepted, rules: [...accepted.rules, allow(TEST_STRANGER_SID)] }
    const canonicalRoot = await fs.realpath(root)
    const fixtureAcl = async env => {
      if (env.OFM_HELPER_ACL_SID) {
        assert.equal(env.OFM_HELPER_ACL_SID, userSid)
        assert.equal(path.dirname(env.OFM_HELPER_ACL_PATH), canonicalRoot)
        // Model the filesystem side effect only in the private test tree.
        await fs.mkdir(env.OFM_HELPER_ACL_PATH, { mode: 0o700 })
        return path.basename(env.OFM_HELPER_ACL_PATH) === 'unprotected' ? { ...accepted, protected: false } : accepted
      }
      return refused
    }
    await withWindowsAclStub({ acl: fixtureAcl }, async ({ state, importFresh }) => {
      const { protectDirectory: subject } = await importFresh(new URL('../filesystem.mjs', import.meta.url))
      assert.equal(await subject(directory), await fs.realpath(directory))
      assert.equal(state.calls.icacls.length, 0, 'fresh directory must not be exposed with default ACLs first')
      const createScript = Buffer.from(state.calls.powershell.at(-1).args.at(-1), 'base64').toString('utf16le')
      assert.match(createScript, /SetAccessRuleProtection\(\$true,\$false\)/)
      assert.match(createScript, /CreateDirectory\(\$env:OFM_HELPER_ACL_PATH,\$security\)/)
      await assert.rejects(subject(path.join(root, 'unprotected')), code('HELPER_STORAGE_UNSAFE'))
      await assert.rejects(subject(directory), code('HELPER_STORAGE_UNSAFE'))
      const readScript = Buffer.from(state.calls.powershell.at(-1).args.at(-1), 'base64').toString('utf16le')
      assert.doesNotMatch(readScript, /CreateDirectory|SetAccessRuleProtection/)
    })
  })

  test('protectDirectory wires whoami /groups membership through the Administrators-owner path and rejects foreign or Deny ACEs', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-helper-admin-acl-'))
    t.after(async () => {
      assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith('ofm-helper-admin-acl-'))
      await fs.rm(directory, { recursive: true, force: true })
    })
    const privateAcl = { owner: administratorsSid, rules: [allow(userSid), allow(systemSid)] }
    await withWindowsAclStub({ member: true, acl: privateAcl }, async ({ state, importFresh }) => {
      const { protectDirectory: subject } = await importFresh(new URL('../filesystem.mjs', import.meta.url))
      assert.equal(await subject(directory), await fs.realpath(directory))
      assert.ok(state.calls.whoami.some(args => args.includes('/groups')))
      assert.ok(state.calls.icacls.at(-1).includes(`*${userSid}:(OI)(CI)F`))
      assert.ok(state.calls.icacls.at(-1).includes('*S-1-5-18:(OI)(CI)F'))
      state.acl = { owner: administratorsSid, rules: [allow(administratorsSid), allow(systemSid)] }
      await assert.rejects(subject(directory), code('HELPER_STORAGE_UNSAFE'))
      state.acl = { owner: administratorsSid, rules: [allow(userSid), allow(administratorsSid), allow(systemSid)] }
      await assert.rejects(subject(directory), code('HELPER_STORAGE_UNSAFE'))
      state.acl = { owner: administratorsSid, rules: [allow(userSid), allow(systemSid), allow('S-1-1-0')] }
      await assert.rejects(subject(directory), code('HELPER_STORAGE_UNSAFE'))
      state.acl = { owner: administratorsSid, rules: [allow(userSid), allow(systemSid), { sid: 'S-1-5-32-545', type: 'Deny' }] }
      await assert.rejects(subject(directory), code('HELPER_STORAGE_UNSAFE'))
      state.acl = { owner: TEST_STRANGER_SID, rules: [allow(TEST_STRANGER_SID), allow(systemSid)] }
      await assert.rejects(subject(directory), code('HELPER_STORAGE_UNSAFE'))
    })
    await withWindowsAclStub({ member: false, acl: privateAcl }, async ({ importFresh }) => {
      const { protectDirectory: subject } = await importFresh(new URL('../filesystem.mjs', import.meta.url))
      await assert.rejects(subject(directory), code('HELPER_STORAGE_UNSAFE'))
    })
  })
})

describe('F24 trusted helpers: locked fixture bytes, actual filesystem and Windows Job Objects', { concurrency: 2, timeout: 400_000 }, () => {
  test('registration is inert; plan discloses locked transitive versions, bytes, purpose and permissions', { timeout: 45_000 }, async t => {
    const f = await setup(t)
    const plan = f.m.plan(f.spec.ref)
    assert.equal(plan.length, 2); assert.equal(plan[0].id, 'fixture-node'); assert.equal(plan[1].requires[0].sha256, f.spec.runtimeRef.sha256)
    assert.equal(plan[1].permissions.process, true); assert.equal(plan[1].permissions.files, 'session'); assert.ok(plan.every(row => row.purpose && row.sha256.length === 64))
    assert.equal((await f.m.describe(f.spec.ref)).state, 'NOT_READY'); assert.equal(f.m.snapshot().sessions.length, 0)
    await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_NOT_READY'))
  })

  test('prepare verifies bytes, uses an absolute locked Node runtime with empty PATH, and survives restart', { timeout: 60_000 }, async t => {
    process.env.OFM_FIXTURE_USER_SECRET = `fixture-private-${randomUUID()}`
    t.after(() => { delete process.env.OFM_FIXTURE_USER_SECRET })
    const f = await setup(t); const updates = []
    assert.equal((await f.m.prepare(f.spec.ref, { onProgress: update => updates.push(update) })).state, 'ready')
    assert.equal((await f.m.describe(f.spec.ref)).processRunnable, true); assert.equal((await f.m.describe(f.spec.ref)).processConnected, false)
    assert.ok(updates.some(row => row.state === 'preparing') && updates.some(row => row.state === 'ready'))
    const handle = await f.m.start(request(f.spec.ref)), env = await handle.call('environment', null)
    assert.equal((await f.m.describe(f.spec.ref)).processConnected, true)
    assert.equal(env.pathEmpty, true); assert.equal(env.forbiddenEnvAbsent, true); assert.equal(env.home, env.cwd)
    assert.equal((await handle.call('echo', { fixture: true })).value.fixture, true)
    await handle.stop(); await f.restart(); assert.equal((await f.m.describe(f.spec.ref)).state, 'ready')
    const fresh = await f.m.start(request(f.spec.ref)); assert.equal((await fresh.call('echo', 7)).value, 7); await fresh.stop()
  })

  test('content, launch, permissions or transitive-lock tampering fails digest validation before IO', () => {
    for (const change of [spec => { spec.helper.launch.args.push('--unlocked') }, spec => { spec.helper.permissions.network.push('https://example.org') }, spec => { spec.helper.requires[0].version = 'different' }, spec => { spec.helper.files[0].sha256 = 'a'.repeat(64) }]) {
      const spec = fixtureLock(); change(spec)
      assert.throws(() => compileLock(spec.lock), any(['HELPER_DIGEST_MISMATCH', 'HELPER_INVALID_LOCK']))
    }
  })

  test('unknown platform, missing transitive dependency, same-version content conflict and unsafe paths are rejected', () => {
    const wrong = fixtureLock({ platform: 'fixture-impossible-platform' }); assert.throws(() => compileLock(wrong.lock).closure(wrong.ref), code('HELPER_PLATFORM_UNSUPPORTED'))
    const missing = fixtureLock(); missing.lock.dependencies.shift(); assert.throws(() => compileLock(missing.lock), code('HELPER_DEPENDENCY_MISSING'))
    const conflict = fixtureLock(), other = structuredClone(conflict.helper); other.purpose = 'Different locked payload'; finalize(other); conflict.lock.dependencies.push(other); assert.throws(() => compileLock(conflict.lock), code('HELPER_LOCK_CONFLICT'))
    for (const unsafe of ['../escape', '/absolute', 'C:/absolute', 'nested/../../escape', 'a\\b', 'file:stream', 'CON', 'trailing.']) {
      const spec = fixtureLock(); spec.helper.files[0].path = unsafe; finalize(spec.helper); assert.throws(() => compileLock(spec.lock), any(['HELPER_FILE_BOUNDARY', 'HELPER_INVALID_LOCK']))
    }
  })

  test('a locked remote/source entry remains NOT_READY without an injected byte source', { timeout: 45_000 }, async t => {
    const spec = assetLock(Buffer.from('fixture-locked-asset')), f = await setup(t, spec)
    await assert.rejects(f.m.prepare(spec.ref), code('HELPER_SOURCE_NOT_READY')); assert.equal((await f.m.describe(spec.ref)).state, 'NOT_READY')
  })

  test('wrong or truncated artifact bytes never install; retry can install correct locked bytes', { timeout: 45_000 }, async t => {
    const bytes = Buffer.from('fixture-correct-content'), spec = assetLock(bytes); let mode = 'wrong'
    const f = await setup(t, spec, { artifactSource: () => mode === 'wrong' ? Buffer.alloc(bytes.length, 1) : mode === 'short' ? bytes.subarray(0, -1) : bytes })
    await assert.rejects(f.m.prepare(spec.ref), code('HELPER_DIGEST_MISMATCH')); mode = 'short'
    await assert.rejects(f.m.prepare(spec.ref), code('HELPER_SIZE_MISMATCH')); mode = 'right'
    assert.equal((await f.m.prepare(spec.ref)).state, 'ready'); assert.equal((await fs.readdir(path.join(f.directory, 'staging'))).length, 0)
  })

  test('cancel interrupted preparation removes staging and retry succeeds after a manager restart', { timeout: 45_000 }, async t => {
    const bytes = Buffer.alloc(1024 * 1024, 7), spec = assetLock(bytes), entered = defer(); let slow = true
    const f = await setup(t, spec, { artifactSource: async function* ({ signal }) {
      for (let offset = 0; offset < bytes.length; offset += 4096) { entered.resolve(); if (slow) await new Promise(resolve => setTimeout(resolve, 5)); if (signal.aborted) return; yield bytes.subarray(offset, offset + 4096) }
    } })
    const controller = new AbortController(), pending = f.m.prepare(spec.ref, { signal: controller.signal }); pending.catch(() => {})
    await entered.promise; controller.abort(); await assert.rejects(pending, code('HELPER_CANCELLED'))
    assert.equal((await fs.readdir(path.join(f.directory, 'staging'))).length, 0)
    slow = false; await f.restart(); assert.equal((await f.m.prepare(spec.ref)).state, 'ready')
  })

  test('uncooperative source is bounded by preparation timeout and never becomes installed', { timeout: 45_000 }, async t => {
    const spec = assetLock(Buffer.from('fixture')), f = await setup(t, spec, { artifactSource: () => new Promise(() => {}) })
    await assert.rejects(f.m.prepare(spec.ref, { timeoutMs: 30 }), code('HELPER_CANCELLED')); assert.equal((await f.m.describe(spec.ref)).state, 'NOT_READY')
  })

  test('actual installation IO failure leaves no ready artifact and a later retry recovers', { timeout: 45_000 }, async t => {
    const bytes = Buffer.from('fixture'), spec = assetLock(bytes), f = await setup(t, spec, { artifactSource: () => bytes })
    const blocker = path.join(f.directory, 'installed', spec.ref.sha256); await fs.writeFile(blocker, 'fixture-obstruction')
    await assert.rejects(f.m.prepare(spec.ref), any(['HELPER_STORAGE_FAILED', 'HELPER_STORAGE_UNSAFE']))
    assert.equal((await f.m.describe(spec.ref)).state, 'NOT_READY'); await fs.unlink(blocker)
    assert.equal((await f.m.prepare(spec.ref)).state, 'ready')
  })

  test('artifact tampering and unexpected files are detected before any new process starts', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref)
    const file = path.join(f.directory, 'installed', f.spec.ref.sha256, 'helper.mjs')
    await fs.appendFile(file, '\n// fixture corruption')
    await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_NOT_READY')); assert.equal(f.m.snapshot().sessions.length, 0)
    await f.m.prepare(f.spec.ref); await fs.writeFile(path.join(path.dirname(file), 'extra.mjs'), 'fixture')
    assert.equal((await f.m.describe(f.spec.ref)).state, 'NOT_READY')
  })

  test('restart discards abandoned staging/session directories and never replays an executable', { timeout: 45_000 }, async t => {
    const spec = assetLock(Buffer.from('fixture')), f = await setup(t, spec, { artifactSource: () => Buffer.from('fixture') })
    await f.m.prepare(spec.ref); await f.m.close()
    for (const name of ['staging', 'sessions']) { await fs.mkdir(path.join(f.directory, name, 'abandoned')); await fs.writeFile(path.join(f.directory, name, 'abandoned', 'opaque.bin'), 'fixture') }
    await f.restart(); assert.equal((await fs.readdir(path.join(f.directory, 'staging'))).length, 0); assert.equal((await fs.readdir(path.join(f.directory, 'sessions'))).length, 0)
    assert.equal((await f.m.describe(spec.ref)).state, 'ready'); assert.equal(f.m.snapshot().sessions.length, 0)
  })

  test('policy, actual package helper permission, account scope and host authorization are all required', { timeout: 45_000 }, async t => {
    const f = await setup(t, fixtureLock(), { policy: undefined }); await f.m.prepare(f.spec.ref)
    await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_POLICY_DENIED'))
    await f.restart({ authorize: undefined, policy: () => true }); await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_AUTHORIZATION_REQUIRED'))
    await f.restart({ policy: () => true, authorize: () => true }); await assert.rejects(f.m.start(request(f.spec.ref, { permissions: { helpers: [], storage: true, network: [] } })), code('HELPER_CAPABILITY_DENIED'))
    await assert.rejects(f.m.start(request(f.spec.ref, { accountRef: { ...accountRef, packageId: 'other-package' } })), code('HELPER_CAPABILITY_DENIED'))
  })

  test('bounded RPC correlates replies and rejects unlisted methods, too many calls and private remote errors', { timeout: 60_000 }, async t => {
    const f = await setup(t, fixtureLock({ maxPending: 2 })); await f.m.prepare(f.spec.ref)
    const h = await f.m.start(request(f.spec.ref)), first = h.call('echo', { delayMs: 100 }), second = h.call('echo', 2)
    await assert.rejects(h.call('echo', 3), code('HELPER_RPC_LIMIT')); assert.equal((await second).value, 2); await first
    await assert.rejects(h.call('unlisted', null), code('HELPER_METHOD_DENIED'))
    const hidden = `fixture-private-${randomUUID()}`
    await assert.rejects(h.call('fail', hidden), error => { assert.equal(error.code, 'HELPER_REMOTE_FAILED'); assert.ok(!error.stack.includes(hidden)); return true })
    assert.ok(!JSON.stringify(f.m.snapshot()).includes(hidden)); await h.stop()
  })

  test('rejected async policy and authorization decisions deny safely without an unhandled rejection', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref)
    await f.restart({ policy: async () => { throw Error('fixture-private-policy-detail') } })
    await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_POLICY_DENIED'))
    await f.restart({ authorize: async () => { throw Error('fixture-private-authorization-detail') } })
    await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_AUTHORIZATION_REQUIRED'))
    await new Promise(resolve => setImmediate(resolve)); assert.equal(f.m.snapshot().sessions.length, 0)
  })

  test('transitive runtime permissions are disclosed to authorization and required from the caller', { timeout: 60_000 }, async t => {
    const spec = fixtureLock(); spec.runtime.permissions.network = ['https://fixture.example']; finalize(spec.runtime); spec.runtimeRef.sha256 = spec.runtime.descriptor.sha256; finalize(spec.helper); spec.ref.sha256 = spec.helper.descriptor.sha256
    let disclosure
    const f = await setup(t, spec, { authorize: (_scope, value) => { disclosure = value; return true } }); await f.m.prepare(spec.ref)
    await assert.rejects(f.m.start(request(spec.ref)), code('HELPER_CAPABILITY_DENIED'))
    assert.deepEqual(disclosure.permissions.network, ['https://fixture.example']); assert.equal(disclosure.dependencies.length, 2)
    const h = await f.m.start(request(spec.ref, { permissions: { helpers: [spec.ref.id], storage: true, network: ['https://fixture.example'] } })); await h.stop()
  })

  test('policy revocation blocks private file access and a late RPC result rejects and closes the session', { timeout: 60_000 }, async t => {
    let allowed = true
    const f = await setup(t, fixtureLock(), { policy: () => allowed }); await f.m.prepare(f.spec.ref)
    const h = await f.m.start(request(f.spec.ref)); await h.writeFile('fixture.txt', 'fixture-private')
    const pending = h.call('echo', { delayMs: 150 }); pending.catch(() => {}); allowed = false
    await assert.rejects(h.readFile('fixture.txt'), code('HELPER_POLICY_DENIED'))
    await assert.rejects(h.writeFile('new.txt', 'fixture'), code('HELPER_POLICY_DENIED'))
    await assert.rejects(pending, code('HELPER_POLICY_DENIED')); await h.stop(); assert.equal(f.m.snapshot().sessions.length, 0)
  })

  for (const method of ['huge', 'invalid', 'wrongId']) test(`invalid ${method} RPC output closes only its owned helper process`, { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref)
    const h = await f.m.start(request(f.spec.ref))
    await assert.rejects(h.call(method, null), any(['HELPER_FRAME_LIMIT', 'HELPER_PROTOCOL_ERROR']))
    await h.stop(); assert.equal(f.m.snapshot().sessions.length, 0)
    const fresh = await f.m.start(request(f.spec.ref)); assert.equal((await fresh.call('echo', 'ok')).value, 'ok'); await fresh.stop()
  })

  for (const mode of ['--wrong-nonce', '--no-ready']) test(`readiness ${mode} never reports a ready session and startup is bounded`, { timeout: 60_000 }, async t => {
    const f = await setup(t, fixtureLock({ args: [mode] })); await f.m.prepare(f.spec.ref)
    await assert.rejects(f.m.start(request(f.spec.ref), { readyTimeoutMs: mode === '--no-ready' ? 2000 : 10000 }), any(['HELPER_PROTOCOL_ERROR', 'HELPER_TIMEOUT']))
    assert.equal(f.m.snapshot().sessions.length, 0)
  })

  test('RPC deadline and caller cancellation kill the owned session rather than leaving background work', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref)
    const h = await f.m.start(request(f.spec.ref)); await assert.rejects(h.call('hang', null, { timeoutMs: 30 }), code('HELPER_TIMEOUT')); await h.stop()
    const second = await f.m.start(request(f.spec.ref)), controller = new AbortController(), pending = second.call('hang', null, { signal: controller.signal }); controller.abort()
    await assert.rejects(pending, code('HELPER_CANCELLED')); await second.stop(); assert.equal(f.m.snapshot().sessions.length, 0)
  })

  test('different packages and accounts have separate private cwd/files; stopping one leaves another alive', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref)
    const first = await f.m.start(request(f.spec.ref, { accountRef })), second = await f.m.start(request(f.spec.ref, { packageId: 'other-package', accountRef: { ...accountRef, packageId: 'other-package', accountId: 'other-account' } }))
    const a = await first.call('environment', null), b = await second.call('environment', null); assert.notEqual(a.cwd, b.cwd); assert.notEqual(a.pid, b.pid)
    await first.writeFile('nested/fixture.txt', 'private-first'); assert.equal((await first.readFile('nested/fixture.txt')).toString(), 'private-first')
    await assert.rejects(second.readFile('nested/fixture.txt')); await first.stop()
    assert.equal((await second.call('echo', 'alive')).value, 'alive'); await second.stop()
  })

  test('file API rejects traversal, absolute paths, alternate streams, reserved devices, symlinks and byte overflow', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref); const h = await f.m.start(request(f.spec.ref))
    for (const file of ['../escape', '/absolute', 'C:/absolute', 'a:stream', 'NUL', '.launch.json']) await assert.rejects(h.writeFile(file, 'fixture'), code('HELPER_FILE_BOUNDARY'))
    await assert.rejects(h.writeFile('too-big.bin', Buffer.alloc(4 * 1024 * 1024 + 1)), code('HELPER_FILE_BOUNDARY'))
    const env = await h.call('environment', null), outside = path.join(f.directory, 'outside'); await fs.mkdir(outside)
    await fs.symlink(outside, path.join(env.cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(h.writeFile('link/escape', 'fixture'), any(['HELPER_STORAGE_UNSAFE', 'HELPER_FILE_BOUNDARY']))
    await fs.unlink(path.join(env.cwd, 'link')); await h.stop()
  })

  test('real Windows Job Object terminates detached child and grandchild when the helper is stopped', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref); const h = await f.m.start(request(f.spec.ref))
    const tree = await h.call('spawnTree', {}); assert.ok([tree.root, tree.child, tree.grandchild].every(alive))
    await h.stop(); await gone([tree.root, tree.child, tree.grandchild])
  })

  test('direct helper exit kills otherwise persistent descendants and leaves another package session usable', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref)
    const first = await f.m.start(request(f.spec.ref)), second = await f.m.start(request(f.spec.ref, { packageId: 'other-package' }))
    const tree = await first.call('spawnTree', { exitParent: true }); await gone([tree.root, tree.child, tree.grandchild])
    assert.equal((await second.call('echo', 'still-running')).value, 'still-running'); await first.stop(); await second.stop()
  })

  test('host crash closes its Job through a bound process handle and a new manager recovers stale ownership', { timeout: 75_000 }, async t => {
    const f = await setup(t); await f.m.close()
    const input = path.join(f.directory, 'fixture-host-input.json'); await fs.writeFile(input, JSON.stringify({ lock: f.spec.lock, ref: f.spec.ref }), { mode: 0o600 })
    const childScript = fileURLToPath(new URL('./fixtures/host-crash.mjs', import.meta.url))
    const child = fork(childScript, [f.directory, input], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, timeout: 45000 })
    child.stdout.resume(); child.stderr.resume(); t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
    const message = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Fixture host readiness deadline')), 35000)
      child.once('message', value => { clearTimeout(timer); resolve(value) }); child.once('error', reject)
      child.once('exit', () => { clearTimeout(timer); reject(new Error('Fixture host exited')) })
    })
    assert.equal(message.ready, true); const tree = message.tree
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited
    await gone([tree.root, tree.child, tree.grandchild], 8000)
    await f.restart(); assert.equal(f.m.snapshot().sessions.length, 0); assert.equal((await f.m.describe(f.spec.ref)).state, 'ready')
  })

  test('nonce-bound loopback listener is actually owned by the helper session', { timeout: 75_000 }, async t => {
    const f = await setup(t, fixtureLock({ args: ['--port'], ports: 'loopback' })); await f.m.prepare(f.spec.ref)
    const h = await f.m.start(request(f.spec.ref), { readyTimeoutMs: 30000 })
    assert.ok(Number.isInteger(h.status().port)); const port = h.status().port; await h.stop()
    await assert.rejects(new Promise((resolve, reject) => { const socket = net.connect(port, '127.0.0.1'); socket.once('connect', () => { socket.destroy(); resolve() }); socket.once('error', reject) }))
  })

  test('helper cannot claim a listener owned by a different host process', { timeout: 75_000 }, async t => {
    const listener = net.createServer(socket => socket.end())
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve)); t.after(() => listener.close())
    const f = await setup(t, fixtureLock({ args: ['--foreign-port', String(listener.address().port)], ports: 'loopback' })); await f.m.prepare(f.spec.ref)
    await assert.rejects(f.m.start(request(f.spec.ref), { readyTimeoutMs: 30000 }), code('HELPER_PORT_BOUNDARY'))
  })

  test('mutable PID handoff cannot forge an unrelated root process identity', { timeout: 60_000 }, async t => {
    const f = await setup(t, fixtureLock({ args: ['--foreign-root', String(process.pid)] })); await f.m.prepare(f.spec.ref)
    await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_PROTOCOL_ERROR')); assert.equal(f.m.snapshot().sessions.length, 0)
  })

  test('auth bridge exposes only locked operations and bound account/revision, never a credential authority', { timeout: 60_000 }, async t => {
    let revision = 3, observations = []
    const spec = fixtureLock({ hostOperations: ['credential.commit'] }), f = await setup(t, spec, { authPort: async context => {
      observations.push(context); assert.equal(context.operation, 'credential.commit'); assert.deepEqual(context.accountRef, accountRef); assert.equal(context.packageId, accountRef.packageId)
      if (context.expectedRevision !== revision) throw Error('fixture-stale-private-detail')
      revision++; return { revision }
    } })
    await f.m.prepare(spec.ref); const h = await f.m.start(request(spec.ref, { accountRef }))
    const accepted = await h.call('hostAuth', { operation: 'credential.commit', expectedRevision: 3, input: { accountRef: { ...accountRef, accountId: 'attacker-chosen' }, value: 'fixture-private' } })
    assert.equal(accepted.ok, true); assert.equal(accepted.result.revision, 4)
    const denied = await h.call('hostAuth', { operation: 'credential.commit', expectedRevision: 3, input: {} }); assert.equal(denied.ok, false); assert.ok(!JSON.stringify(denied).includes('fixture-stale-private-detail'))
    const arbitrary = await h.call('hostAuth', { operation: 'credential.read-any-secret', expectedRevision: 4, input: {} }); assert.equal(arbitrary.ok, false); assert.equal(observations.length, 2)
    assert.ok(!JSON.stringify(f.m.snapshot()).includes('fixture-private')); await h.stop()
  })

  test('missing auth port is NOT_READY and cannot be replaced by an unrestricted worker callback', { timeout: 45_000 }, async t => {
    const f = await setup(t, fixtureLock({ hostOperations: ['credential.commit'] })); await f.m.prepare(f.spec.ref)
    await assert.rejects(f.m.start(request(f.spec.ref, { accountRef })), code('HELPER_AUTH_NOT_READY'))
  })

  test('provider-bound initial login needs no fabricated account; restricted port commits, rejects stale CAS and refreshes through real F03 persistence', { timeout: 75_000 }, async t => {
    const authDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-f24-auth-')), provider = { packageId: accountRef.packageId, providerId: accountRef.providerId }
    let authority = await openAuthAuthority({ directory: authDirectory, policy: () => true }), secretSequence = 0
    const secret = `fixture-helper-auth-private-${randomUUID()}`
    t.after(async () => { await authority.close(); assert.equal(path.dirname(authDirectory), os.tmpdir()); assert.ok(path.basename(authDirectory).startsWith('ofm-f24-auth-')); await fs.rm(authDirectory, { recursive: true, force: true }) })
    authority.registerProvider({ ...provider, methods: [{ id: 'fixture-manual', kind: 'manual', label: 'Fixture manual', inputSchema: { type: 'object' }, resumable: true }], adapter: {
      begin: async () => ({ state: 'waiting', privateState: { privateMarker: secret } }),
      step: async ({ privateState }) => { assert.equal(privateState.privateMarker, secret); return { state: 'completed', credential: { secrets: { fixture: `${secret}-${++secretSequence}` } } } },
      refresh: async () => ({ secrets: { fixture: `${secret}-${++secretSequence}` } }),
    } })
    const sessions = new Map(), observations = []
    const spec = fixtureLock({ hostOperations: ['auth.begin', 'auth.step', 'auth.cancel', 'credential.commit', 'credential.refresh'] }), f = await setup(t, spec, { authPort: async context => {
      observations.push(context.operation); assert.equal(context.packageId, provider.packageId); assert.equal(context.providerId, provider.providerId)
      let result
      if (context.operation === 'auth.begin') {
        result = await authority.auth.begin({ ...provider, methodId: 'fixture-manual', input: {}, ...(context.accountRef ? { accountRef: context.accountRef, expectedRevision: context.expectedRevision } : {}) })
        sessions.set(context.sessionId, { correlation: { transactionId: result.transactionId, nonce: result.nonce }, accountRef: context.accountRef, expectedRevision: context.expectedRevision })
      } else if (context.operation === 'credential.refresh') {
        const account = await authority.accounts.refresh(context.accountRef, { expectedRevision: context.expectedRevision, signal: context.signal })
        return { revision: account.revision }
      } else {
        const bound = sessions.get(context.sessionId); assert.ok(bound)
        assert.deepEqual(bound.accountRef, context.accountRef); assert.equal(bound.expectedRevision, context.expectedRevision)
        if (context.operation === 'auth.cancel') result = await authority.auth.cancel(bound.correlation)
        else result = await authority.auth.step({ ...bound.correlation, input: context.input })
      }
      return { state: result.state, ...(result.accountRef ? { accountRef: result.accountRef, revision: authority.accounts.get(result.accountRef).revision } : {}) }
    } })
    await f.m.prepare(spec.ref)
    await assert.rejects(f.m.start(request(spec.ref)), code('HELPER_AUTH_NOT_READY'))
    const initial = await f.m.start(request(spec.ref, { providerId: provider.providerId }))
    assert.equal((await initial.call('hostAuth', { operation: 'auth.begin', input: {} })).result.state, 'waiting')
    const beforeDenied = observations.length
    assert.equal((await initial.call('hostAuth', { operation: 'credential.commit', expectedRevision: 0, input: {} })).ok, false); assert.equal(observations.length, beforeDenied)
    const created = await initial.call('hostAuth', { operation: 'auth.step', input: {} }); assert.equal(created.ok, true); assert.equal(created.result.revision, 1)
    const actualRef = created.result.accountRef; await initial.stop()
    await assert.rejects(f.m.start(request(spec.ref, { accountRef: actualRef, providerId: 'another-provider' })), code('HELPER_CAPABILITY_DENIED'))
    const bound = await f.m.start(request(spec.ref, { accountRef: actualRef }))
    const begin = revision => bound.call('hostAuth', { operation: 'auth.begin', expectedRevision: revision, input: {} })
    assert.equal((await begin(1)).ok, true)
    await authority.accounts.update(actualRef, { expectedRevision: 1, label: 'Fixture concurrent edit' })
    assert.equal((await bound.call('hostAuth', { operation: 'credential.commit', expectedRevision: 1, input: {} })).ok, false)
    assert.equal(authority.accounts.get(actualRef).revision, 2)
    assert.equal((await begin(2)).ok, true)
    const committed = await bound.call('hostAuth', { operation: 'credential.commit', expectedRevision: 2, input: { accountRef: { ...actualRef, accountId: 'untrusted-input' } } })
    assert.equal(committed.ok, true); assert.equal(committed.result.revision, 3)
    const refreshed = await bound.call('hostAuth', { operation: 'credential.refresh', expectedRevision: 3, input: {} }); assert.equal(refreshed.ok, true); assert.equal(refreshed.result.revision, 4)
    assert.ok(!JSON.stringify([created, committed, refreshed, f.m.snapshot()]).includes(secret))
    await bound.stop(); await f.m.close(); await authority.close()
    authority = await openAuthAuthority({ directory: authDirectory, policy: () => true })
    assert.equal(authority.accounts.get(actualRef).revision, 4)
    assert.equal(await authority.withCredential(actualRef, ({ credential }) => credential.secrets.fixture), `${secret}-${secretSequence}`)
    assert.ok(!(await fs.readFile(path.join(authDirectory, 'vault.json'), 'utf8')).includes(secret))
  })

  test('uninstall stops active helpers, preserves unrelated data, and refuses a runtime still needed by an installed helper', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref); const h = await f.m.start(request(f.spec.ref))
    await assert.rejects(f.m.uninstall(f.spec.runtimeRef), code('HELPER_IN_USE'))
    const tree = await h.call('spawnTree', {})
    await f.m.uninstall(f.spec.ref); await gone([tree.root, tree.child, tree.grandchild]); assert.equal((await f.m.describe(f.spec.ref)).state, 'NOT_READY')
    await f.m.uninstall(f.spec.runtimeRef); assert.equal((await fs.readdir(path.join(f.directory, 'installed'))).length, 0)
    await f.m.prepare(f.spec.ref); assert.equal((await f.m.describe(f.spec.ref)).state, 'ready')
  })

  test('concurrent startup and uninstall serialize validation and process ownership before removing bytes', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref)
    const starting = f.m.start(request(f.spec.ref)), removing = f.m.uninstall(f.spec.ref)
    const h = await starting; await removing; assert.equal(h.status().state, 'stopped'); assert.equal(f.m.snapshot().sessions.length, 0)
    assert.equal((await f.m.describe(f.spec.ref)).state, 'NOT_READY'); assert.equal((await f.m.describe(f.spec.ref)).processConnected, false)
    await f.m.prepare(f.spec.ref); const fresh = await f.m.start(request(f.spec.ref)); assert.equal((await fresh.call('echo', 'reinstalled')).value, 'reinstalled'); await fresh.stop()
  })

  test('global/package concurrency limits are enforced without impacting an active session', { timeout: 60_000 }, async t => {
    const f = await setup(t, fixtureLock(), { maxSessions: 2, maxSessionsPerPackage: 1 }); await f.m.prepare(f.spec.ref)
    const first = await f.m.start(request(f.spec.ref)); await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_BUSY'))
    const second = await f.m.start(request(f.spec.ref, { packageId: 'other-package' })); await assert.rejects(f.m.start(request(f.spec.ref, { packageId: 'third-package' })), code('HELPER_BUSY'))
    assert.equal((await first.call('echo', 1)).value, 1); await first.stop(); await second.stop()
  })

  test('close during pending startup or RPC aborts ownership and rejects all later work', { timeout: 60_000 }, async t => {
    const f = await setup(t); await f.m.prepare(f.spec.ref); const h = await f.m.start(request(f.spec.ref))
    const pending = h.call('hang', null); pending.catch(() => {}); const firstClose = f.m.close(), secondClose = f.m.close(); assert.equal(firstClose, secondClose)
    await firstClose; await assert.rejects(pending, any(['HELPER_CANCELLED', 'HELPER_PROCESS_EXITED']))
    await assert.rejects(f.m.start(request(f.spec.ref)), code('HELPER_CLOSED'))
    await f.restart(); const start = f.m.start(request(f.spec.ref)); start.catch(() => {}); await f.m.close(); await assert.rejects(start, any(['HELPER_CLOSED', 'HELPER_CANCELLED']))
  })

  test('manager excludes a concurrent owner, preserves abandoned guards, and rejects unknown state versions', { timeout: 45_000 }, async t => {
    const spec = assetLock(Buffer.from('fixture')), f = await setup(t, spec)
    await assert.rejects(openHelperManager({ directory: f.directory, lock: spec.lock }), code('HELPER_MANAGER_LOCKED'))
    await f.m.close(); const guard = path.join(f.directory, '.manager.guard'); await fs.writeFile(guard, JSON.stringify({ pid: 1, nonce: 'fixture-abandoned' }))
    await assert.rejects(f.restart(), code('HELPER_RECOVERY_REQUIRED')); assert.equal(JSON.parse(await fs.readFile(guard, 'utf8')).nonce, 'fixture-abandoned'); await fs.unlink(guard)
    const state = path.join(f.directory, 'state.json'); await fs.writeFile(state, JSON.stringify({ version: 99, entries: [] }))
    await assert.rejects(f.restart(), code('HELPER_RECOVERY_REQUIRED')); assert.equal(JSON.parse(await fs.readFile(state, 'utf8')).version, 99)
  })
})
