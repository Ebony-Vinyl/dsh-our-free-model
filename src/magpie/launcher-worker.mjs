// OFM-owned F24 protocol bridge. The selected CLI does not speak this protocol.
import fs from 'node:fs/promises'
import path from 'node:path'
import net from 'node:net'
import http from 'node:http'
import readline from 'node:readline'
import { spawn } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'

const posix = ['darwin', 'linux'].includes(process.platform) && process.argv[2] === '--posix' && typeof process.send === 'function'
const die = () => process.exit(61)
const normalizedPath = value => posix ? path.resolve(value) : path.resolve(value).toLowerCase()
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && normalizedPath(a) === normalizedPath(b)
let child, info, profile, configFile, settings, launching = false, monitoring = false
const safeDirs = []

async function plain(file, directory = false) {
  const stat = await fs.lstat(file)
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) || !samePath(await fs.realpath(file), file)) throw Error()
  if (posix && (stat.uid !== process.getuid() || (stat.mode & 0o077))) throw Error()
  return stat
}
async function directory(file) { await fs.mkdir(file, { recursive: true, mode: 0o700 }); await plain(file, true); safeDirs.push(file); return file }
async function digest(file) {
  const before = await plain(file), handle = await fs.open(file, 'r'), hash = createHash('sha256')
  try { for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk) } finally { await handle.close() }
  const after = await plain(file)
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw Error()
  return hash.digest('hex')
}
async function lease() { const server = net.createServer(socket => socket.destroy()); await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) }); return server }
const closeServer = server => new Promise(resolve => server.close(resolve))
function request(cookie) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: info.webPort, path: '/api/settings', method: 'GET', headers: { accept: 'application/json', ...(cookie ? { cookie: `magpie_web_${info.webPort}=${info.token}` } : {}) }, agent: false }, res => {
      const chunks = []; let size = 0
      res.on('data', chunk => { size += chunk.length; if (size > 256 * 1024) req.destroy(new Error()); else chunks.push(chunk) })
      res.once('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, bytes: Buffer.concat(chunks) }) }); res.once('error', reject)
    })
    const timer = setTimeout(() => req.destroy(new Error()), 1000)
    req.once('error', error => { clearTimeout(timer); reject(error) }); req.end()
  })
}
export async function check() {
  const invalid = () => { throw new Error('POLICY_INVALID') }
  if (!child || child.exitCode !== null || child.signalCode !== null) throw Error()
  for (const dir of safeDirs) await plain(dir, true)
  if ((await plain(configFile)).size > 256 * 1024) invalid()
  const saved = JSON.parse(await fs.readFile(configFile, 'utf8'))
  for (const name of ['noAutoUpdate', 'noAutoDownload']) if (saved[name] !== true) invalid()
  if (saved.noAccountDiscovery !== undefined && typeof saved.noAccountDiscovery !== 'boolean') invalid()
  if (![undefined, false].includes(saved.autoRestart) || ![undefined, false].includes(saved.lan) || saved.port !== info.gatewayPort) invalid()
  if ((await request(false)).status !== 401) invalid()
  const response = await request(true)
  if (response.status !== 200) invalid()
  let body; try { body = JSON.parse(response.bytes.toString('utf8')) } catch { invalid() }
  if (!body || Array.isArray(body) || String(body.version).replace(/^v/, '') !== info.version.replace(/^v/, '') || !samePath(body.dir, path.dirname(configFile))) invalid()
  for (const name of ['noAutoUpdate', 'noAutoDownload']) if (body[name] !== true) invalid()
  if (body.noAccountDiscovery !== undefined && typeof body.noAccountDiscovery !== 'boolean') invalid()
  if (![undefined, false].includes(body.autoRestart) || ![undefined, false].includes(body.lan) || body.port !== info.gatewayPort) invalid()
  if (child.exitCode !== null || child.signalCode !== null) throw Error()
  return { ready: true }
}
export async function launch(input, supervisor) {
  if (child || launching) throw Error()
  launching = true
  if (!input || !samePath(input.executable, input.executable) || !path.isAbsolute(input.executable) || !path.isAbsolute(input.dataDir) || !/^v\d+\.\d+\.\d+$/.test(input.version) || !/^[a-f0-9]{64}$/.test(input.sha256) || input.nodeVersion !== process.versions.node || !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 30000) throw Error()
  if (!supervisor && await digest(input.executable) !== input.sha256) throw Error()
  profile = await directory(input.dataDir)
  const dirs = {}
  for (const name of ['home', 'config', 'cache', 'data', 'state', 'runtime', 'tmp', 'appdata', 'localappdata']) dirs[name] = await directory(path.join(profile, name))
  const config = await directory(path.join(dirs.config, 'magpie')); configFile = path.join(config, 'settings.json')
  const present = await fs.lstat(configFile).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
  if (present) { await plain(configFile); if (present.size > 256 * 1024) throw Error(); settings = JSON.parse(await fs.readFile(configFile, 'utf8')); if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error() } else settings = {}
  const web = await lease()
  let gateway
  try {
    gateway = await lease()
    info = { wrapperPid: process.pid, pid: null, webPort: web.address().port, gatewayPort: gateway.address().port, token: randomBytes(32).toString('hex'), version: input.version }
    const next = { ...settings, port: info.gatewayPort, lan: false, noAutoUpdate: true, noAutoDownload: true, autoRestart: false, ...(present ? {} : { noAccountDiscovery: true }) }
    const temporary = path.join(config, `.${randomBytes(12).toString('hex')}.next`)
    const file = await fs.open(temporary, 'wx', 0o600)
    try { await file.writeFile(JSON.stringify(next)); await file.sync() } finally { await file.close() }
    await fs.rename(temporary, configFile)
  } finally {
    await closeServer(web)
    if (gateway) await closeServer(gateway)
  }
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: posix ? '/usr/bin:/bin' : '', HOME: dirs.home, USERPROFILE: dirs.home, APPDATA: dirs.appdata, LOCALAPPDATA: dirs.localappdata,
    XDG_CONFIG_HOME: dirs.config, XDG_CACHE_HOME: dirs.cache, XDG_DATA_HOME: dirs.data, XDG_STATE_HOME: dirs.state, XDG_RUNTIME_DIR: dirs.runtime, TEMP: dirs.tmp, TMP: dirs.tmp, TMPDIR: dirs.tmp,
    MAGPIE_ADDR: `127.0.0.1:${info.gatewayPort}`, MAGPIE_WEB_KEY: info.token, MAGPIE_NO_INSTALL: '1', MAGPIE_NO_HANDOVER: '1', MAGPIE_NO_SHORTCUT: '1', MAGPIE_NO_STATS: '1', DO_NOT_TRACK: '1' }
  const args = ['web', '--addr', `127.0.0.1:${info.webPort}`, '--no-open']
  const options = { cwd: profile, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  if (supervisor) {
    await supervisor.prepare(info)
    child = await supervisor.spawn(input, args, options)
  } else child = spawn(input.executable, args, options)
  info.pid = child.pid
  let outputBytes = 0
  const failed = supervisor ? supervisor.failed : die
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { outputBytes += chunk.length; if (outputBytes > 1024 * 1024) failed() })
  child.once('error', failed)
  if (supervisor) await supervisor.started(child)
  else child.once('exit', die)
  const until = Date.now() + input.timeoutMs
  let healthy = false
  while (Date.now() < until && !supervisor?.signal.aborted) {
    if (!supervisor || await supervisor.checkPorts()) {
      try { await check(); healthy = true; break } catch (error) {
        if (error.message === 'POLICY_INVALID' || child.exitCode !== null || child.signalCode !== null) throw Error()
      }
    }
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  if (!healthy || supervisor?.signal.aborted) throw Error()
  if (!supervisor) {
    const monitor = setInterval(async () => { if (monitoring) return; monitoring = true; try { await check() } catch { die() } finally { monitoring = false } }, 250)
    monitor.unref()
  }
  return info
}

if (!posix) {
  const nonce = process.env.OFM_HELPER_NONCE, sessionId = process.env.OFM_HELPER_SESSION
  if (process.env.OFM_HELPER_PROTOCOL !== 'ofm-helper-rpc/1' || !nonce || !sessionId) process.exit(60)
  const send = message => process.stdout.write(JSON.stringify(message) + '\n')
  const sockets = new Set()
  const control = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => {})
    let held = Buffer.alloc(0)
    socket.setTimeout(2000, () => socket.destroy())
    socket.on('data', chunk => {
      held = Buffer.concat([held, chunk]); if (held.length > 4096) return socket.destroy()
      if (held.includes(10)) {
        try { const value = JSON.parse(held.toString().trim()); if (value.protocol !== 'ofm-helper-port/1' || value.nonce !== nonce || value.sessionId !== sessionId) throw Error(); socket.end(JSON.stringify({ nonce, sessionId }) + '\n') } catch { socket.destroy() }
      }
    })
  })
  await new Promise((resolve, reject) => { control.once('error', reject); control.listen(0, '127.0.0.1', resolve) })
  send({ type: 'ready', protocol: 'ofm-helper-rpc/1', nonce, sessionId, pid: process.pid, port: control.address().port })
  const lines = readline.createInterface({ input: process.stdin })
  lines.on('line', async line => {
    try {
      if (Buffer.byteLength(line) > 65536) return die()
      const message = JSON.parse(line)
      if (message.type !== 'call' || typeof message.id !== 'string') return die()
      try {
        const result = message.method === 'launch' ? await launch(message.input) : message.method === 'check' ? await check() : (() => { throw Error() })()
        send({ type: 'result', id: message.id, ok: true, result })
      } catch { send({ type: 'result', id: message.id, ok: false, error: { code: 'MAGPIE_LAUNCHER_NOT_READY' } }); setTimeout(die, 10) }
    } catch { die() }
  })
  lines.on('close', die)
}
