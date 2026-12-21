// OFM-owned fixture only. No network, provider accounts or external programs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { powershell, protectDirectory, windowsSystem } from '../filesystem.mjs'

const execute = promisify(execFile)
const script = fileURLToPath(new URL('../windows-job.ps1', import.meta.url))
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
  return { directory, launch: spec => execute(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Spec', spec],
    { cwd: directory, env, windowsHide: true, timeout: 20_000, maxBuffer: 65536 }) }
}
const specFor = (directory, ownerFile, args = ['-e', "process.stdout.write('OFM_JOB_BOOTSTRAP_OK')"]) => ({
  executable: node, args, cwd: directory, hostPid: process.pid, ownerFile, maxProcesses: 16, maxMemoryBytes: 1024 * 1024 * 1024,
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
