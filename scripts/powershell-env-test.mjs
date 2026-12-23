/**
 * Regression suite for issue #1247: inherited MSIX PowerShell 7 PSModulePath
 * entries (containing Core-only Microsoft.PowerShell.Security / Utility manifests)
 * must not break Windows PowerShell 5.1 ACL/process helpers.
 *
 * Run: node scripts/powershell-env-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { cleanPowerShellEnv } from '../src/plugin-platform/windows-powershell.mjs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { protectDirectory as installProtectDirectory } from '../src/plugin-platform/install/disk.mjs'
import { protectDirectory as helperProtectDirectory } from '../src/plugin-platform/helpers/filesystem.mjs'
import { preparePrivateDirectory as authPreparePrivateDirectory } from '../src/plugin-platform/auth/security.mjs'
import { launchClientTerminal } from '../packages/standalone/client-terminal.mjs'

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failures += 1
    console.log(`FAIL ${name} — ${error?.message ?? error}`)
  }
}

await check('filter module paths without broadening the selected environment', async () => {
  const base = Object.freeze({
    SystemRoot: 'C:\\Windows', PATH: '', KEEP: 'yes', DROP_UNDEF: undefined,
    PSModulePath: 'C:\\Core', PSMODULEPATH: 'C:\\upper', psmodulepath: 'C:\\lower',
  })
  assert.deepEqual(cleanPowerShellEnv(base), { SystemRoot: base.SystemRoot, PATH: '', KEEP: 'yes' })
})

await check('Administrators can own a private directory but cannot receive an access grant', async () => {
  const { allow, TEST_ADMINISTRATORS_SID: group, TEST_USER_SID: user, TEST_SYSTEM_SID: system, withWindowsAclStub } =
    await import('../src/plugin-platform/tests/fixtures/windows-private-acl-fixture.mjs')
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofm-auth-owner-'))
  const root = process.env.SystemRoot
  try {
    const acl = [{ owner: group, rules: [allow(user), allow(system)] }]
    for (const member of [true, false]) {
      await withWindowsAclStub({ member, acl }, async ({ importFresh, state }) => {
        const { verifyPrivatePaths } = await importFresh(new URL('../src/plugin-platform/auth/security.mjs', import.meta.url))
        const verify = () => verifyPrivatePaths([directory])
        if (!member) return assert.rejects(verify, { code: 'AUTH_STORAGE_UNSAFE' })
        await verify()
        for (const rules of [[allow(group), allow(system)], [...acl[0].rules, allow(group)]]) {
          state.acl = [{ owner: group, rules }]
          await assert.rejects(verify, { code: 'AUTH_STORAGE_UNSAFE' })
        }
      })
      assert.equal(process.env.SystemRoot, root)
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

// Exercise the real installation path with Windows process calls stubbed on all hosts.
await check('installer isolates the ACL reader and rejects failed writes or unexpected permissions', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofm-ps-install-'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const previous = process.env.PSModulePath
  const original = childProcess.execFile
  const owner = 'S-1-5-21-1234'
  let mode = 'ok', writes = 0, reads = 0
  try {
    process.env.PSModulePath = 'C:\\Core'
    Object.defineProperty(process, 'platform', { value: 'win32' })
    childProcess.execFile = (file, args, options, callback) => {
      if (file.endsWith('whoami.exe')) return callback(null, { stdout: owner })
      if (file.endsWith('icacls.exe')) {
        writes++
        assert.deepEqual(args, [root, '/inheritance:r', '/grant:r', '*' + owner + ':(OI)(CI)F', '/grant:r', '*S-1-5-18:(OI)(CI)F'])
        return callback(mode === 'write' ? new Error('icacls failed') : null, {})
      }
      assert.ok(file.endsWith('powershell.exe'))
      reads++
      assert.equal(options.env.OFM_INSTALL_ACL_PATH, root)
      // Windows enumerates PATH using the spelling inherited from the parent
      // (often "Path"). The sanitized environment is a case-sensitive object.
      const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path')
      if (pathKey) assert.equal(options.env[pathKey], process.env[pathKey])
      assert.ok(!Object.keys(options.env).some(k => k.toLowerCase() === 'psmodulepath'))
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le')
      assert.match(script, /\[System\.IO\.Directory\]::GetAccessControl\(\$env:OFM_INSTALL_ACL_PATH\)/)
      const rules = [owner, 'S-1-5-18'].map(sid => ({ sid, type: 'Allow' }))
      if (mode === 'foreign') rules.push({ sid: 'S-1-1-0', type: 'Allow' })
      const acl = { owner: mode === 'owner' ? 'S-1-5-18' : owner, rules }
      callback(null, { stdout: JSON.stringify(acl) })
    }
    syncBuiltinESMExports()
    const { protectDirectory } = await import('../src/plugin-platform/install/disk.mjs?fixture')
    assert.equal(await protectDirectory(root), root)
    for (mode of ['foreign', 'owner']) {
      await assert.rejects(protectDirectory(root), { code: 'INSTALL_STORAGE_UNSAFE' })
    }
    mode = 'write'
    await assert.rejects(protectDirectory(root), /icacls failed/)
    assert.equal(writes, 4)
    assert.equal(reads, 3)
  } finally {
    childProcess.execFile = original
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
    if (previous === undefined) delete process.env.PSModulePath
    else process.env.PSModulePath = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await check('helper retries transient contention only, honors cancellation and rejects unverifiable ACLs', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofm-ps-helper-'))
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const original = childProcess.execFile
  const owner = 'S-1-5-21-1234'
  let mode = 'busy', reads = 0
  const groupLookup = Promise.withResolvers()
  const controller = new AbortController()
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    childProcess.execFile = (file, args, options, callback) => {
      if (file.endsWith('whoami.exe') && args[0] === '/groups') {
        if (mode !== 'cancel-group') return callback(null, { stdout: '"Administrators","Alias","S-1-5-32-544","Enabled"' })
        groupLookup.resolve(options.signal)
        if (!options.signal) return callback(new Error('missing signal'))
        options.signal.addEventListener('abort', () => callback(options.signal.reason), { once: true })
        return
      }
      if (file.endsWith('whoami.exe')) return callback(null, { stdout: owner })
      if (file.endsWith('icacls.exe')) return callback(null, {})
      assert.equal(options.env.OFM_HELPER_ACL_PATH, root)
      reads++
      if (mode === 'busy' && reads === 1) return callback(Object.assign(new Error(), { code: 'EBUSY' }))
      if (mode === 'denied') return callback(Object.assign(new Error('private'), { code: 'EACCES' }))
      if (mode === 'invalid') return callback(null, { stdout: '{' })
      const rules = [owner, 'S-1-5-18'].map(sid => ({ sid, type: 'Allow', inherited: false }))
      if (mode === 'foreign') rules.push({ sid: 'S-1-1-0', type: 'Allow' })
      callback(null, { stdout: JSON.stringify({ owner: mode.endsWith('-group') ? 'S-1-5-32-544' : owner, rules }) })
    }
    syncBuiltinESMExports()
    const { protectDirectory } = await import('../src/plugin-platform/helpers/filesystem.mjs?acl-fixture')
    assert.equal(await protectDirectory(root), root)
    assert.equal(reads, 2)
    for (mode of ['denied', 'invalid']) await assert.rejects(protectDirectory(root), { code: 'HELPER_STORAGE_FAILED' })
    mode = 'foreign'
    await assert.rejects(protectDirectory(root), { code: 'HELPER_STORAGE_UNSAFE' })
    await assert.rejects(protectDirectory(root, { signal: AbortSignal.abort() }), { name: 'AbortError' })
    assert.equal(reads, 5)
    mode = 'cancel-group'
    const checking = protectDirectory(root, { signal: controller.signal })
    const lookupSignal = await groupLookup.promise
    controller.abort()
    await assert.rejects(checking, { name: 'AbortError' })
    assert.equal(lookupSignal?.aborted, true)
    mode = 'retry-group'
    assert.equal(await protectDirectory(root, { signal: new AbortController().signal }), root)
  } finally {
    childProcess.execFile = original
    syncBuiltinESMExports()
    Object.defineProperty(process, 'platform', platform)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await check('client-terminal: Windows ACL setup strips PSModulePath and uses .NET SetAccessControl', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofm-ps-term-'))
  try {
    // Windows launch validates the suffix even on POSIX. Never execute this file.
    const executable = path.join(root, 'fixture.exe')
    fs.writeFileSync(executable, '')
    let seenExecEnv = null
    let seenExecScript = ''
    let seenSpawnEnv = null
    const fakeEnv = {
      PATH: 'C:\\fixture',
      SystemRoot: 'C:\\Windows',
      PSMODULEPATH: 'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe\\Modules',
    }
    const handle = await launchClientTerminal({
      executable,
      args: [],
      cwd: root,
      env: fakeEnv,
    }, {
      platform: 'win32',
      profileDir: root,
      env: fakeEnv,
      async exec(_file, args, settings) {
        seenExecEnv = settings.env
        seenExecScript = Buffer.from(args.at(-1), 'base64').toString('utf16le')
        return { stdout: '', stderr: '' }
      },
      spawn(_file, _args, settings) {
        seenSpawnEnv = settings.env
        const child = new EventEmitter()
        child.stdout = new PassThrough()
        child.stderr = new PassThrough()
        child.stdin = new Writable({ write(_c, _e, cb) { cb() } })
        child.stdin.once('finish', () => child.emit('close', 0))
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({
            event: 'ready', pid: 1001, childPid: 1002, birth: '1', startedAt: '2026-12-13T00:00:00Z',
            tty: { input: true, output: true, error: true },
          }) + '\n')
        })
        return child
      },
    })
    try {
      assert.ok(seenExecEnv && !Object.keys(seenExecEnv).some(k => k.toLowerCase() === 'psmodulepath'),
        'exec env must not inherit PSModulePath')
      assert.ok(seenSpawnEnv && !Object.keys(seenSpawnEnv).some(k => k.toLowerCase() === 'psmodulepath'),
        'spawn env must not inherit PSModulePath')
      assert.match(seenExecScript, /\[System\.IO\.Directory\]::SetAccessControl\(/)
      assert.match(seenExecScript, /SetOwner\(\$ofmSid\)/)
      assert.match(seenExecScript, /SetAccessRuleProtection\(\$true, \$false\)/)
      assert.deepEqual(seenExecEnv, { SystemRoot: fakeEnv.SystemRoot, PATH: fakeEnv.PATH })
      assert.deepEqual(seenSpawnEnv, seenExecEnv)
      assert.ok(!/\bSet-Acl\b/.test(seenExecScript), 'must not rely on Microsoft.PowerShell.Security Set-Acl')
    } finally {
      assert.deepEqual(await handle.stop(), { ok: true })
    }
    assert.deepEqual(fs.readdirSync(path.join(root, '.client-terminals')), [])
    let spawned = false
    await assert.rejects(launchClientTerminal({ executable, cwd: root, env: fakeEnv }, {
      platform: 'win32', profileDir: root, env: fakeEnv,
      exec: async () => { throw new Error('fixture ACL write failed') },
      spawn: () => { spawned = true },
    }), { code: 'TERMINAL_ERROR' })
    assert.equal(spawned, false, 'must not start the supervisor after ACL failure')
    assert.deepEqual(fs.readdirSync(path.join(root, '.client-terminals')), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

if (process.platform === 'win32') {
  await check('win32 real-powershell: poisoned Core-only PSModulePath does not break install/helper/auth ACL verification', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ps-poison-'))
    const poisonModules = path.join(root, 'WindowsApps', 'Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe', 'Modules')
    const secMod = path.join(poisonModules, 'Microsoft.PowerShell.Security', '7.0.0.0')
    fs.mkdirSync(secMod, { recursive: true })
    fs.writeFileSync(path.join(secMod, 'Microsoft.PowerShell.Security.psd1'), [
      '@{',
      "  GUID = 'A94C8C7E-9810-47C0-B8AF-65089C13A35A'",
      "  ModuleVersion = '7.0.0.0'",
      "  CompatiblePSEditions = @('Core')",
      "  CmdletsToExport = @('Get-Acl', 'Set-Acl')",
      '}',
    ].join('\n'), 'utf8')

    // Also poison Microsoft.PowerShell.Utility so ConvertTo-Json / ConvertFrom-Json
    // would fail if PSModulePath were inherited into Windows PowerShell 5.1.
    const utilMod = path.join(poisonModules, 'Microsoft.PowerShell.Utility', '7.0.0.0')
    fs.mkdirSync(utilMod, { recursive: true })
    fs.writeFileSync(path.join(utilMod, 'Microsoft.PowerShell.Utility.psd1'), [
      '@{',
      "  GUID = '1DA87E53-152B-403E-98DC-74D7B4D63D59'",
      "  ModuleVersion = '7.0.0.0'",
      "  CompatiblePSEditions = @('Core')",
      "  CmdletsToExport = @('ConvertTo-Json', 'ConvertFrom-Json')",
      '}',
    ].join('\n'), 'utf8')

    const saved = {}
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase() === 'psmodulepath') {
        saved[key] = process.env[key]
        delete process.env[key]
      }
    }
    process.env.PSModulePath = `${poisonModules};C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules`
    try {
      const installDir = path.join(root, 'install-store')
      const helperDir = path.join(root, 'helper-store')
      const authDir = path.join(root, 'auth-store')
      assert.equal(await installProtectDirectory(installDir), fs.realpathSync(installDir))
      assert.equal(await helperProtectDirectory(helperDir), fs.realpathSync(helperDir))
      assert.equal(await authPreparePrivateDirectory(authDir), fs.realpathSync(authDir))
    } finally {
      for (const key of Object.keys(process.env)) {
        if (key.toLowerCase() === 'psmodulepath') delete process.env[key]
      }
      for (const [key, value] of Object.entries(saved)) process.env[key] = value
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
} else {
  console.log('skip win32 real-powershell check on non-Windows host')
}

if (failures === 0) console.log('powershell-env-test: OK')
else { console.error(`powershell-env-test: ${failures} failure(s)`); process.exit(1) }
