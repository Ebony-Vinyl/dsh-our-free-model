import readline from 'node:readline'

// Only fixed protocol values cross the startup pipe. Even error.code can be
// supplied by a loaded module, so never serialize arbitrary codes or messages.
const stages = new Set([
  'DATA_DIRECTORY_CREATE', 'DATA_DIRECTORY_LOCK', 'SERVICE_STORAGE', 'RUNTIME_INIT', 'CHANNEL_INIT',
  'LOCAL_HUB_STORAGE', 'LOCAL_HUB_INIT', 'MANAGEMENT_INIT', 'PORT_BIND', 'SERVICE_FINALIZE',
])
const causes = new Set([
  'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED', 'ERR_UNKNOWN_FILE_EXTENSION',
  'EACCES', 'EPERM', 'EBUSY', 'EEXIST', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENOSPC', 'EROFS',
  'EIO', 'EMFILE', 'ENFILE', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ETIMEDOUT',
  'HELPER_STORAGE_UNSAFE', 'HELPER_STORAGE_FAILED', 'HELPER_RECOVERY_REQUIRED', 'HELPER_MANAGER_LOCKED',
  'LH_STORAGE_UNSAFE', 'LH_STORAGE_FAILED',
])

// 桌面壳只控制自己启动的服务；stdin 关闭表示父进程已经离开。
let service
let closing
let parentGone = false
const input = readline.createInterface({ input: process.stdin })
const stop = () => {
  parentGone = true
  if (closing || !service) return closing
  closing = service.close().catch(() => { process.exitCode = 1 }).finally(() => {
    input.close()
    process.stdin.destroy()
  })
  return closing
}
// A parent that has gone away cannot receive another response; close the
// service cleanly instead of crashing on an unhandled stdout EPIPE.
process.stdout.on('error', () => { void stop() })
input.on('line', line => {
  if (line === 'shutdown') { void stop(); return }
  if (parentGone || closing || line.length > 1024) return
  let request
  try { request = JSON.parse(line) } catch { return }
  if (request?.protocol !== 'ofm-desktop-command/v1' || request.command !== 'bootstrap' ||
      typeof request.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(request.requestId)) return
  const response = { protocol: 'ofm-desktop-bootstrap/v1', requestId: request.requestId,
    product: service?.product, pid: process.pid, port: service?.port }
  try {
    if (!service) throw new Error('Not ready')
    response.managementUrl = service.createManagementBootstrap()
  } catch {
    // Correlation IDs are bounded above; never echo errors, keys, or input.
    response.code = service ? 'BOOTSTRAP_FAILED' : 'NOT_READY'
  }
  process.stdout.write(JSON.stringify(response) + '\n')
})
input.on('close', () => { void stop() })
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

let stage = 'ARGUMENTS'
try {
  const args = process.argv.slice(2)
  const options = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--no-refresh') options.refresh = false
    else if (args[i] === '--data-dir' && args[i + 1]) options.dataDir = args[++i]
    else if (args[i] === '--port' && /^\d+$/.test(args[i + 1] ?? '')) options.port = Number(args[++i])
    else if (args[i] === '--native-candidate' && args[i + 1]) options.nativeCandidate = args[++i]
    else throw new Error('桌面服务启动参数无效')
  }
  // A desktop launch has no user-visible switch for this, and its market is
  // expected to install native packages. The Rust shell already stamps
  // OFM_DESKTOP_VERSION on this process, so tests and manual host runs that do
  // not set it keep the previous behavior.
  if (options.nativeCandidate === undefined && process.env.OFM_DESKTOP_VERSION) options.nativeCandidate = 'auto'
  // Importing the service (or any transitive dependency) can fail before it
  // gets a chance to start. Keep that failure inside the same handshake.
  stage = 'MODULE_LOAD'
  const { startStandalone } = await import('../standalone/service.mjs')
  if (typeof startStandalone !== 'function') throw new TypeError()
  stage = 'SERVICE_CONFIG'
  // The shell has a 30s handshake deadline. Local Studio may need several
  // independent Windows permission checks, each with its own 30s budget.
  service = await startStandalone({ ...options, backgroundLocalHub: true, onStartupStage: next => { stage = stages.has(next) ? next : 'START' } })
  if (parentGone) await stop()
  else process.stdout.write(JSON.stringify({
    protocol: 'ofm-desktop-ready/v1', product: service.product, pid: process.pid,
    port: service.port, managementUrl: service.managementUrl,
  }) + '\n')
} catch (error) {
  const detail = error?.code
  const cause = causes.has(detail) ? detail : undefined
  const code = stage === 'DATA_DIRECTORY_LOCK' && cause === 'EEXIST' ? 'DATA_DIRECTORY_IN_USE' : stage + '_FAILED'
  process.stdout.write(JSON.stringify({ protocol: 'ofm-desktop-error/v1', code, cause }) + '\n')
  process.exitCode = 1
  input.close()
  process.stdin.destroy()
}
