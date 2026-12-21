// OFM-owned fixture only. No network, provider accounts or external programs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { powershell, protectDirectory, windowsSystem } from '../filesystem.mjs'

const execute = promisify(execFile)
const script = fileURLToPath(new URL('../windows-job.ps1', import.meta.url))
const source = fileURLToPath(new URL('../windows-job.cs', import.meta.url))
const node = await fs.realpath(process.execPath)
const win = process.platform === 'win32'
async function workspace(t) {
  const parent = await fs.realpath(os.tmpdir())
  const scratch = await fs.mkdtemp(path.join(parent, 'ofm-windows-job-bootstrap-'))
  t.after(async () => {
    assert.equal(path.dirname(scratch), parent)
    assert.match(path.basename(scratch), /^ofm-windows-job-bootstrap-/)
    await fs.rm(scratch, { recursive: true, force: true })
  })
  const directory = await protectDirectory(path.join(scratch, 'private'))
  const env = { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', WINDIR: process.env.SystemRoot ?? 'C:\\Windows',
    COMSPEC: windowsSystem('cmd.exe'), PATH: '', HOME: directory, USERPROFILE: directory, TMP: directory, TEMP: directory, TMPDIR: directory }
  return { directory, launch: (spec, scriptPath = script) => execute(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Spec', spec],
    { cwd: directory, env, windowsHide: true, timeout: 20_000, maxBuffer: 65536 }) }
}
const specFor = (directory, ownerFile, args = ['-e', "process.stdout.write('OFM_JOB_BOOTSTRAP_OK')"]) => ({
  executable: node, args, cwd: directory, hostPid: process.pid, ownerFile, maxProcesses: 16, maxMemoryBytes: 1024 * 1024 * 1024,
})

test('the Windows supervisor script pins the exact shipped C# bytes', async () => {
  const [body, bootstrap] = await Promise.all([fs.readFile(source), fs.readFile(script, 'utf8')])
  const pin = /if \(\$sourceSha -cne '([a-f0-9]{64})'\)/.exec(bootstrap)?.[1]
  assert.equal(createHash('sha256').update(body).digest('hex'), pin)
})

test('Windows Job opens a literal UTF-8 spec and completes with stdin left open', { skip: !win, timeout: 35_000 }, async t => {
  const { directory, launch } = await workspace(t)
  const ownerFile = path.join(directory, 'owner-结果')
  const specPath = path.join(directory, 'job-夹具 [literal].json')
  const spec = specFor(directory, ownerFile, ['-e', 'process.stdout.write(process.argv[1])', 'OFM_JOB_启动成功'])
  await fs.writeFile(specPath, JSON.stringify(spec), { flag: 'wx' })
  // execFile leaves stdin open; the child must still complete and write its owner.
  const { stdout, stderr } = await launch(specPath)
  assert.equal(stdout, 'OFM_JOB_启动成功')
  assert.equal(stderr, '')
  assert.match(await fs.readFile(ownerFile, 'utf8'), /^[1-9][0-9]*$/)
})

test('Windows Job refuses malformed, wrongly typed or oversized specs before starting anything', { skip: !win, timeout: 135_000 }, async t => {
  const { directory, launch } = await workspace(t)
  const ownerFile = path.join(directory, 'never-owner')
  const specPath = path.join(directory, 'bad.json')
  const base = specFor(directory, ownerFile)
  const { executable: _missing, ...incomplete } = base
  for (const bytes of ['{"unterminated":', JSON.stringify(incomplete), JSON.stringify({ ...base, hostPid: String(base.hostPid) }),
    JSON.stringify({ ...base, args: [5] }), Buffer.from([0xff, 0xfe, 0x7b, 0x00, 0x7d, 0x00]), Buffer.alloc(1048577, 32)]) {
    await fs.writeFile(specPath, bytes)
    await assert.rejects(launch(specPath), error => error.code === 127 && error.stderr.trim() === 'HELPER_WINDOWS_JOB_FAILED')
    await assert.rejects(fs.lstat(ownerFile), { code: 'ENOENT' })
  }
})

test('Windows Job process limit blocks the same verified descendant that can run at the normal limit', { skip: !win, timeout: 35_000 }, async t => {
  const { directory, launch } = await workspace(t)
  const fixture = path.join(directory, 'process-limit.cjs')
  const grandchildMarker = path.join(directory, 'descendant-ran')
  const probe = [
    "const { spawnSync } = require('node:child_process')",
    "const marker = process.argv[2]",
    "const program = \"require('node:fs').writeFileSync(process.argv[1], 'ran', {flag:'wx'})\"",
    "process.stdout.write('ATTEMPT ' + process.pid + '\\n')",
    "const child = spawnSync(process.execPath, ['-e', program, marker], { stdio: 'ignore', windowsHide: true, timeout: 5000 })",
    // Node's async spawn throws synchronously for some Windows errors; spawnSync
    // reports the outcome explicitly rather than losing the actual attempt.
    "if (child.error) {",
    "  if (child.pid > 0 || !['UNKNOWN', 'EPERM', 'EACCES', 'EAGAIN', 'ENOMEM'].includes(child.error.code)) process.exitCode = 3",
    "  else process.stdout.write('REJECTED\\n')",
    "} else if (child.status === 0 && child.signal === null && child.pid > 0) process.stdout.write('STARTED\\n')",
    "else process.exitCode = 4",
  ].join('\n')
  await fs.writeFile(fixture, probe, { flag: 'wx' })
  // Use identical executable, args and private cwd. The Job process ceiling is
  // the only input change that can prevent the otherwise working grandchild.
  for (const maximum of [1, 16]) {
    const specPath = path.join(directory, 'process-' + maximum + '.json')
    const ownerFile = path.join(directory, 'owner-' + maximum)
    await fs.writeFile(specPath, JSON.stringify({ ...specFor(directory, ownerFile, [fixture, grandchildMarker]), maxProcesses: maximum }), { flag: 'wx' })
    const { stdout, stderr } = await launch(specPath)
    assert.equal(stderr, '')
    const owner = (await fs.readFile(ownerFile, 'utf8')).trim()
    const frame = /^ATTEMPT ([1-9][0-9]*)\r?\n(REJECTED|STARTED)\r?\n$/.exec(stdout)
    assert.ok(frame && frame[1] === owner, 'the owner-bound helper actually attempted the grandchild')
    if (maximum === 1) {
      assert.equal(frame[2], 'REJECTED')
      await assert.rejects(fs.lstat(grandchildMarker), { code: 'ENOENT' })
    } else {
      assert.equal(frame[2], 'STARTED')
      assert.equal(await fs.readFile(grandchildMarker, 'utf8'), 'ran')
    }
  }
})

test('Windows Job rejects corrupted supervisor source before starting or writing an owner', { skip: !win, timeout: 35_000 }, async t => {
  const { directory, launch } = await workspace(t)
  const installed = path.join(directory, 'corrupt package')
  await fs.mkdir(installed)
  const alteredScript = path.join(installed, 'windows-job.ps1')
  await fs.copyFile(script, alteredScript)
  const bytes = await fs.readFile(source)
  assert.equal(bytes.subarray(0, 3).toString('ascii'), '// ')
  bytes[3] ^= 1 // Change a comment, not the compilation outcome.
  await fs.writeFile(path.join(installed, 'windows-job.cs'), bytes, { flag: 'wx' })
  const ownerFile = path.join(directory, 'never-owner')
  const specPath = path.join(directory, 'valid.json')
  await fs.writeFile(specPath, JSON.stringify(specFor(directory, ownerFile)), { flag: 'wx' })
  await assert.rejects(launch(specPath, alteredScript), error => error.code === 127 &&
    error.stdout === '' && error.stderr.trim() === 'HELPER_WINDOWS_JOB_FAILED')
  await assert.rejects(fs.lstat(ownerFile), { code: 'ENOENT' })
})
