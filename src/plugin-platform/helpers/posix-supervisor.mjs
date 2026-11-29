// Host-owned POSIX supervisor. The private session cwd is the ownership fence
// for detached grandchildren which have already been reparented by the OS.
import fs from 'node:fs'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execute = promisify(execFile)
const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
if (fs.realpathSync(process.cwd()) !== fs.realpathSync(spec.cwd) || !Number.isSafeInteger(spec.hostPid) || spec.hostPid !== process.ppid) throw new Error('HELPER_SUPERVISOR_SCOPE')
const child = spawn(spec.executable, spec.args, { cwd: spec.cwd, env: process.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
let closing
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function ownedProcesses() {
  if (process.platform === 'linux') {
    return fs.readdirSync('/proc').filter(value => /^\d+$/.test(value)).filter(pid => {
      try { return fs.realpathSync(`/proc/${pid}/cwd`) === spec.cwd } catch { return false }
    }).map(Number)
  }
  // lsof can return 1 with valid matches when an unrelated process is
  // inaccessible. Preserve those matches; never fall back to all PIDs.
  const { stdout } = await execute('/usr/sbin/lsof', ['-t', '-a', '-d', 'cwd', '+d', spec.cwd], { timeout: 1500, maxBuffer: 65536 }).catch(error => {
    if (error.code === 1) return { stdout: error.stdout ?? '' }
    throw error
  })
  return stdout.trim().split(/\s+/).map(Number)
}
async function close(code = 0) {
  if (closing) return closing
  closing = (async () => {
    clearInterval(parentWatch)
    // Kill the original process group, then collect detached processes which
    // still own this private cwd. Never select by executable name or user PID.
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
    for (let turn = 0; turn < 4; turn++) {
      try {
        for (const pid of await ownedProcesses()) {
          if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== spec.hostPid) {
            try { process.kill(pid, 'SIGKILL') } catch {}
          }
        }
      } catch { process.exitCode = 1 }
      await pause(40)
    }
    process.exit(code)
  })()
  return closing
}
const parentWatch = setInterval(() => { if (process.ppid !== spec.hostPid) void close(1) }, 100)
child.on('error', () => { void close(1) })
child.on('exit', code => { void close(code ?? 1) })
child.stdin.on('error', () => {})
process.stdin.on('error', () => { void close(1) })
process.stdout.on('error', () => { void close(1) })
process.stderr.on('error', () => { void close(1) })
process.on('SIGTERM', () => { void close() })
process.on('SIGINT', () => { void close() })
fs.writeFileSync(spec.ownerFile, String(child.pid), { mode: 0o600 })
process.stdin.pipe(child.stdin)
child.stdout.pipe(process.stdout)
child.stderr.pipe(process.stderr)
