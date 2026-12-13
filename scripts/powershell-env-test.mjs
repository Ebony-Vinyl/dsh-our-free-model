/**
 * Regression suite for issue #1247: inherited MSIX PowerShell 7 PSModulePath
 * entries (containing Core-only Microsoft.PowerShell.Security / Utility manifests)
 * must not break Windows PowerShell 5.1 ACL/process helpers.
 *
 * Run: node scripts/powershell-env-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { protectDirectory as installProtectDirectory, cleanPowerShellEnv as installCleanEnv } from '../src/plugin-platform/install/disk.mjs'
import { protectDirectory as helperProtectDirectory, cleanPowerShellEnv as helperCleanEnv } from '../src/plugin-platform/helpers/filesystem.mjs'
import { preparePrivateDirectory as authPreparePrivateDirectory, cleanPowerShellEnv as authCleanEnv } from '../src/plugin-platform/auth/security.mjs'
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

await check('cleanPowerShellEnv: strips PSModulePath case-insensitively while preserving other variables and extras', async () => {
  for (const clean of [installCleanEnv, helperCleanEnv, authCleanEnv]) {
    const out = clean({ OFM_EXTRA: 'ok' }, {
      SystemRoot: 'C:\\Windows',
      PSModulePath: 'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe\\Modules',
      PSMODULEPATH: 'C:\\poison-upper',
      psmodulepath: 'C:\\poison-lower',
      KEEP: 'yes',
      DROP_UNDEF: undefined,
    })
    assert.equal(out.SystemRoot, 'C:\\Windows')
    assert.equal(out.KEEP, 'yes')
    assert.equal(out.OFM_EXTRA, 'ok')
    assert.ok(!Object.keys(out).some(k => k.toLowerCase() === 'psmodulepath'))
    assert.equal('DROP_UNDEF' in out, false)
  }
})

await check('client-terminal: Windows ACL setup strips PSModulePath and uses .NET SetAccessControl', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ps-term-'))
  try {
    let seenExecEnv = null
    let seenExecScript = ''
    let seenSpawnEnv = null
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'))
    const fakeEnv = {
      ...base,
      SystemRoot: 'C:\\Windows',
      PSMODULEPATH: 'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.0.0_x64__8wekyb3d8bbwe\\Modules',
    }
    const handle = await launchClientTerminal({
      executable: process.execPath,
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
      assert.ok(!/\bSet-Acl\b/.test(seenExecScript), 'must not rely on Microsoft.PowerShell.Security Set-Acl')
    } finally {
      await handle.stop().catch(() => {})
    }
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
