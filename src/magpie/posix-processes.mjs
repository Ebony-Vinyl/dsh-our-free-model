import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { execFile } from 'node:child_process'
import { endianness } from 'node:os'
import { promisify } from 'node:util'
import { fail } from './errors.mjs'

const exec = promisify(execFile)
const toolsUnavailable = 'MAGPIE_POSIX_TOOLS_UNAVAILABLE'
// A busy CI host can take well over two seconds to answer a full `ps` scan.
// The scan is a safety snapshot, not a deadline: timing it out turned a real
// process exit into MAGPIE_LAUNCHER_NOT_READY and made cleanup look unconfirmed.
const tools = { env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' }, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }
const pidName = /^[1-9][0-9]*$/
const gone = error => error.code === 'ENOENT' || error.code === 'ESRCH'

// Darwin ps exposes the group but not the session ID. The system Ruby's
// Fiddle calls libproc and getsid using the public struct proc_bsdinfo ABI.
// This also avoids using a second-resolution ps timestamp as PID identity.
const darwinQuery = String.raw`
require 'fiddle/import'
require 'json'
module Darwin
  extend Fiddle::Importer
  dlload '/usr/lib/libSystem.B.dylib'
  extern 'int getsid(int)'
  extern 'int proc_pidinfo(int, int, unsigned long long, void *, int)'
  Info = struct [
    'unsigned int flags', 'unsigned int status', 'unsigned int xstatus', 'unsigned int pid',
    'unsigned int ppid', 'unsigned int uid', 'unsigned int gid', 'unsigned int ruid',
    'unsigned int rgid', 'unsigned int svuid', 'unsigned int svgid', 'unsigned int reserved',
    'char comm[16]', 'char name[32]', 'unsigned int nfiles', 'unsigned int pgid',
    'unsigned int jobc', 'unsigned int tdev', 'unsigned int tpgid', 'int nice',
    'unsigned long long sec', 'unsigned long long usec'
  ]
end
buffer = Darwin::Info.malloc
query = lambda do |pid|
  return nil unless Darwin.proc_pidinfo(pid, 3, 0, buffer, Darwin::Info.size) == Darwin::Info.size
  return nil unless buffer.pid == pid && buffer.sec > 0 && buffer.usec < 1_000_000
  [buffer.ppid, buffer.pgid, buffer.status == 5, "#{buffer.sec}.#{buffer.usec}"]
end
row = lambda do |pid, fallback|
  first = query.call(pid)
  sid = Darwin.getsid(pid)
  again = query.call(pid)
  if sid > 0 && first && again && first[1] == again[1] && first[3] == again[3]
    ppid, pgid, exited, start = again
    { pid: pid, ppid: ppid, pgid: pgid, sid: sid, start: start, exited: exited }
  else
    fallback
  end
end
own = row.call(Process.pid, nil)
abort unless own && own[:ppid] == Process.ppid && own[:pgid] == Process.getpgrp
if ARGV.empty?
  rows = IO.popen(['/bin/ps', '-A', '-o', 'pid=,ppid=,pgid=,state='], &:read)
  abort unless $?.success?
  puts JSON.generate(rows.lines.map do |line|
    pid, ppid, pgid, state = line.split
    abort unless [pid, ppid, pgid].all? { |v| v && v.match?(/\A\d+\z/) } && state
    pid = pid.to_i
    row.call(pid, { pid: pid, ppid: ppid.to_i, pgid: pgid.to_i, exited: state.start_with?('Z') })
  end)
else
  pid = Integer(ARGV.fetch(0), 10)
  selected = row.call(pid, nil)
  if selected.nil?
    begin
      Process.kill(0, pid)
      abort
    rescue Errno::ESRCH
    end
  end
  puts JSON.generate(selected)
end
`

async function darwinProcesses(pid) {
  const args = pid === undefined ? [] : [String(pid)]
  const { stdout } = await exec('/usr/bin/ruby', ['--disable-gems', '-e', darwinQuery, ...args], tools)
  return JSON.parse(stdout)
}

async function linuxProcess(pid) {
  let stat
  try { stat = await fs.readFile('/proc/' + pid + '/stat', 'utf8') }
  catch (error) { if (gone(error)) return null; throw error }
  // comm is parenthesized and may contain spaces or right parentheses.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)
  const [state, ppid, pgid, sid] = fields
  const start = fields[19]
  if (!state || ![ppid, pgid, sid, start].every(value => /^\d+$/.test(value))) fail(toolsUnavailable)
  return { pid, ppid: Number(ppid), pgid: Number(pgid), sid: Number(sid), start, exited: /^[ZXx]$/.test(state) }
}

async function linuxProcesses() {
  const names = await fs.readdir('/proc')
  return (await Promise.all(names.filter(name => pidName.test(name)).map(name => linuxProcess(Number(name))))).filter(Boolean)
}

async function lsof(args) {
  try { return (await exec('/usr/sbin/lsof', args, tools)).stdout }
  catch (error) {
    // lsof uses 1 for an empty selection. Other failures cannot prove absence.
    if (error.code === 1 && !error.stdout?.trim() && !error.stderr?.trim()) return ''
    throw error
  }
}

async function darwinListeners(ports, pid) {
  const filters = pid === undefined ? ports.map(port => '-iTCP:' + port) : ['-iTCP', '-a', '-p', String(pid)]
  const found = await lsof([...filters, '-nP', '-sTCP:LISTEN', '-Fpn'])
  const rows = []
  let owner
  for (const line of found.trimEnd().split('\n')) {
    if (line.startsWith('p')) owner = Number(line.slice(1))
    if (!line.startsWith('n')) continue
    const match = /^(.*):(\d+)$/.exec(line.slice(1))
    if (!match || !Number.isSafeInteger(owner) || owner <= 0) fail(toolsUnavailable)
    if (ports.includes(Number(match[2]))) rows.push({ port: Number(match[2]), owner, loopback: ['127.0.0.1', '[::1]'].includes(match[1]) })
  }
  return rows
}

async function darwinSocketRows(ports) {
  // netstat also reports listeners whose processes lsof cannot inspect.
  const { stdout } = await exec('/usr/sbin/netstat', ['-an', '-p', 'tcp'], tools)
  return stdout.split('\n').flatMap(line => {
    const fields = line.trim().split(/\s+/)
    if (!/^tcp[46]?$/.test(fields[0]) || fields[5] !== 'LISTEN') return []
    const match = /^(.*)\.(\d+)$/.exec(fields[3])
    if (!match) fail(toolsUnavailable)
    const port = Number(match[2])
    return ports.includes(port) ? [{ port, loopback: ['127.0.0.1', '::1'].includes(match[1]) }] : []
  })
}

async function linuxListeners(ports) {
  const loopback = endianness() === 'LE'
    ? ['0100007F', '00000000000000000000000001000000']
    : ['7F000001', '00000000000000000000000000000001']
  const tables = await Promise.all(['tcp', 'tcp6'].map(name => fs.readFile('/proc/net/' + name, 'utf8')))
  return tables.flatMap(table => table.trimEnd().split('\n').slice(1).flatMap(line => {
    const fields = line.trim().split(/\s+/)
    if (fields[3] !== '0A') return []
    const [address, hex] = fields[1].split(':')
    const port = Number.parseInt(hex, 16)
    return ports.includes(port) ? [{ port, inode: fields[9], loopback: loopback.includes(address) }] : []
  }))
}

async function linuxInodes(pid) {
  const directory = '/proc/' + pid + '/fd'
  const names = await fs.readdir(directory)
  return new Set((await Promise.all(names.map(async name => {
    try { return /^socket:\[(\d+)\]$/.exec(await fs.readlink(directory + '/' + name))?.[1] }
    catch (error) { if (!gone(error)) throw error }
  }))).filter(Boolean))
}

async function checked(operation) {
  try { return await operation() } catch { fail(toolsUnavailable) }
}

export function readProcess(pid) {
  return checked(() => process.platform === 'darwin' ? darwinProcesses(pid) : linuxProcess(pid))
}
export async function snapshotProcesses() {
  const rows = await checked(() => process.platform === 'darwin' ? darwinProcesses() : linuxProcesses())
  const table = new Map(rows.map(row => [row.pid, row]))
  if (!table.get(process.pid)?.start) fail(toolsUnavailable)
  return table
}
export async function preflightProcesses() {
  const darwin = process.platform === 'darwin'
  if (darwin) {
    await checked(() => Promise.all(['/bin/ps', '/usr/bin/ruby', '/usr/sbin/lsof', '/usr/sbin/netstat', '/usr/sbin/sysctl'].map(file => fs.access(file, constants.X_OK))))
  }
  const [self, boot] = await Promise.all([
    readProcess(process.pid),
    checked(async () => darwin
      ? (await exec('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], tools)).stdout
      : fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')),
  ])
  if (!self?.start || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(boot.trim())) fail(toolsUnavailable)
  return { self, boot: boot.trim() }
}
export async function verifyListeners(pid, ports) {
  let rows, owned
  if (process.platform === 'darwin') {
    rows = await checked(() => darwinListeners(ports, pid))
    const sockets = await checked(() => darwinSocketRows(ports))
    if (sockets.some(row => !row.loopback)) fail('MAGPIE_POSIX_PORT_OWNERSHIP')
    for (const port of ports) {
      const count = sockets.filter(row => row.port === port).length
      if (count > rows.filter(row => row.port === port).length) {
        // A listener may have appeared between reads. Attribute it before
        // treating a new socket as foreign. The next poll can verify our own.
        const listeners = await checked(() => darwinListeners([port]))
        if (listeners.length < count || listeners.some(row => row.owner !== pid || !row.loopback)) fail('MAGPIE_POSIX_PORT_OWNERSHIP')
        return false
      }
    }
    owned = row => row.owner === pid
  } else {
    rows = await checked(() => linuxListeners(ports))
    const inodes = await checked(() => linuxInodes(pid))
    owned = row => inodes.has(row.inode)
  }
  if (rows.some(row => !row.loopback || !owned(row))) fail('MAGPIE_POSIX_PORT_OWNERSHIP')
  return ports.every(port => rows.some(row => row.port === port))
}

export function portsReleased(ports) {
  if (!ports.length) return Promise.resolve(true)
  return checked(async () => !(await (process.platform === 'darwin' ? darwinSocketRows(ports) : linuxListeners(ports))).length)
}
