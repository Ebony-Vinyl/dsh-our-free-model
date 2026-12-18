/**
 * Regression suite for the Local Hub startup failure where a private data
 * directory already carried an explicit ACE the process did not create.
 *
 * The old Windows protection ran `icacls /inheritance:r /grant:r`, which only
 * replaces the grants it names. An explicit ACE left by an installer, a previous
 * administrator run, or a Deny entry survived, the read-back below then failed,
 * and a perfectly usable data directory became LOCAL_HUB_STORAGE_FAILED /
 * HELPER_STORAGE_UNSAFE. The protection now rebuilds the DACL, so the directory
 * is normalized to {current user, SYSTEM} instead of being rejected.
 *
 * The suite only ever touches a fresh directory under the OS temp directory.
 * Run: node scripts/storage-acl-test.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { protectDirectory } from '../src/plugin-platform/helpers/filesystem.mjs'

let failures = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL  ${name} — ${error?.message ?? error}`)
  }
}

const win32 = process.platform === 'win32'
const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const icacls = path.join(system32, 'icacls.exe')
const administrators = 'S-1-5-32-544'
const systemSid = 'S-1-5-18'

const temp = () => fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofm-storage-acl-'))
/** icacls speaks the OEM code page; latin1 keeps the ASCII ACE markers assertable. */
const rawAcl = target => execFileSync(icacls, [target], { encoding: 'buffer' }).toString('latin1')
/**
 * Read owner and explicit rules through .NET. `icacls /save` writes SDDL, which
 * abbreviates well-known principals (SY, BA), so its SID list is not comparable
 * to the SIDs the implementation validates.
 */
function readAcl(target) {
  const script = `$ErrorActionPreference='Stop';$a=[System.IO.Directory]::GetAccessControl($env:OFM_TEST_ACL_PATH);$r=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])|ForEach-Object{[pscustomobject]@{sid=$_.IdentityReference.Value;type=$_.AccessControlType.ToString()}});[pscustomobject]@{owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;rules=$r}|ConvertTo-Json -Depth 5 -Compress`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const stdout = execFileSync(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, OFM_TEST_ACL_PATH: target } })
  return JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
}
/** The SIDs the DACL actually names, independent of the localized display name. */
const aclSids = target => readAcl(target).rules.map(rule => rule.sid)
function currentUserSid() {
  const out = execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'latin1', windowsHide: true })
  return /"(S-1-[0-9-]+)"/.exec(out)?.[1]
}
/** A failed assertion can leave a DACL that blocks removal; reset before retrying. */
function discard(directory) {
  try { fs.rmSync(directory, { recursive: true, force: true }) } catch {
    try { execFileSync(icacls, [directory, '/reset', '/T'], { stdio: 'ignore' }) } catch { /* best effort */ }
    try { fs.rmSync(directory, { recursive: true, force: true }) } catch { /* leave it to the OS temp cleaner */ }
  }
}

await check('a regular file in place of the directory is still rejected', async () => {
  const root = temp()
  try {
    const blocked = path.join(root, 'blocked')
    fs.writeFileSync(blocked, '')
    // mkdir may report EEXIST/EPERM before the lstat check on Windows; the point
    // is that a file can never be accepted as a private directory.
    await assert.rejects(protectDirectory(blocked), error => ['EEXIST', 'EPERM', 'HELPER_STORAGE_UNSAFE'].includes(error?.code))
  } finally { discard(root) }
})

if (!win32) {
  console.log('skip win32 ACL checks on non-Windows host')
} else {
  await check('a residual explicit Allow ACE is normalized instead of failing the boot', async () => {
    const root = temp()
    const target = path.join(root, 'local-hub')
    try {
      fs.mkdirSync(target)
      fs.writeFileSync(path.join(target, 'sentinel.json'), '{"preserved":true}')
      execFileSync(icacls, [target, '/grant', `*${administrators}:(OI)(CI)F`], { stdio: 'ignore', windowsHide: true })
      // Assert on the SID, not the localized account name icacls prints.
      assert.ok(aclSids(target).includes(administrators), 'fixture must actually carry the extra ACE')

      const resolved = await protectDirectory(target)
      // Compare through the async realpath the implementation returns; the sync
      // variant may answer with the 8.3 short name for the same directory.
      assert.equal(resolved, await fsp.realpath(target))
      assert.equal(fs.readFileSync(path.join(target, 'sentinel.json'), 'utf8'), '{"preserved":true}',
        'normalizing the DACL must not touch the data it protects')

      const acl = rawAcl(target)
      assert.ok(!aclSids(target).includes(administrators), `the extra ACE survived: ${acl}`)
      assert.ok(!acl.includes('(I)'), `inherited ACEs survived: ${acl}`)
      assert.ok(!/\(DENY\)/i.test(acl), `a Deny ACE survived: ${acl}`)
      const sid = currentUserSid()
      const observed = readAcl(target)
      assert.equal(observed.owner, sid, `unexpected owner: ${JSON.stringify(observed)}`)
      assert.equal(observed.rules.length, 2, `expected exactly two rules: ${JSON.stringify(observed)}`)
      assert.deepEqual(observed.rules.map(rule => rule.sid).sort(), [sid, systemSid].sort(),
        `the DACL names unexpected principals: ${JSON.stringify(observed)}`)
      assert.ok(observed.rules.every(rule => rule.type === 'Allow'),
        `the DACL carries a non-Allow rule: ${JSON.stringify(observed)}`)

      // A second open of the same directory must be a no-op, not a new failure.
      assert.equal(await protectDirectory(target), resolved)
    } finally { discard(root) }
  })

  await check('a clean directory keeps its private ACL after repeated opens', async () => {
    const root = temp()
    const target = path.join(root, 'local-hub')
    try {
      assert.equal(await protectDirectory(target), await fsp.realpath(target))
      const acl = rawAcl(target)
      assert.ok(!acl.includes('(I)'), `inherited ACEs survived: ${acl}`)
      assert.ok(!/\(DENY\)/i.test(acl), `a Deny ACE appeared: ${acl}`)
      assert.equal(await protectDirectory(target), await fsp.realpath(target))
    } finally { discard(root) }
  })
}

if (failures === 0) console.log('storage-acl-test: OK')
else { console.error(`storage-acl-test: ${failures} failure(s)`); process.exit(1) }
