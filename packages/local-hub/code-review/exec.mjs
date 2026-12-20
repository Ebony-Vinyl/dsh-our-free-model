import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { LIMITS, safeErrorText } from './util.mjs'
import { CodeReviewError, cancelled } from './errors.mjs'

const DEFAULT_TIMEOUT = 30_000
const WINDOWS_EXTENSIONS = ['.exe', '.com']
const WINDOWS_SHIM_EXTENSIONS = ['.cmd', '.bat']
const WINDOWS_KNOWN_EXTENSIONS = new Set([...WINDOWS_EXTENSIONS, ...WINDOWS_SHIM_EXTENSIONS])

function isWindowsShim(file, platform = process.platform) {
  return platform === 'win32' && WINDOWS_SHIM_EXTENSIONS.includes(path.extname(String(file ?? '')).toLowerCase())
}

function inspectFile(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return null
  } catch { return null }
  return { path: file, shim: isWindowsShim(file, platform) }
}

/**
 * Locate a CLI without executing it. Windows `.cmd`/`.bat` shims are reported
 * as shims so the caller can refuse them explicitly: Node's `execFile` rejects
 * them with `EINVAL` when `shell: false`, and wrapping them in `cmd.exe` would
 * reintroduce shell expansion for user-controlled arguments.
 */
function locateOnPath(command, { envPath = '', platform = process.platform } = {}) {
  if (typeof command !== 'string' || !command) return null
  if (command.includes(path.sep) || command.includes('/')) return inspectFile(path.resolve(command), platform)
  const directories = String(envPath).split(path.delimiter).filter(Boolean)
  const extensions = platform === 'win32' ? [...WINDOWS_EXTENSIONS, ...WINDOWS_SHIM_EXTENSIONS] : ['']
  const names = platform === 'win32' && WINDOWS_KNOWN_EXTENSIONS.has(path.extname(command).toLowerCase())
    ? [command]
    : extensions.map(extension => command + extension)
  for (const directory of directories) {
    for (const name of names) {
      const found = inspectFile(path.join(directory, name), platform)
      if (found) return found
    }
  }
  return null
}

function makeError(command, error, stdout, stderr, signal) {
  const kind = error?.code === 'ENOENT' ? 'missing'
    : error?.code === 'ABORT_ERR' || signal?.aborted ? 'aborted'
      : error?.killed || error?.code === 'ETIMEDOUT' ? 'timeout'
        : error?.code === 'CLI_UNAVAILABLE' ? 'unavailable'
          : error?.code === 'EACCES' || error?.code === 'EPERM' ? 'denied'
            : 'failed'
  const code = kind === 'missing' ? 'CLI_MISSING'
    : kind === 'aborted' ? 'CANCELLED'
      : kind === 'timeout' ? 'TIMEOUT'
        : kind === 'unavailable' || kind === 'denied' ? 'CLI_UNAVAILABLE'
          : 'EXEC_FAILED'
  const reason = kind === 'missing' ? 'CLI_MISSING'
    : kind === 'aborted' ? 'CANCELLED'
      : kind === 'timeout' ? 'CLI_TIMEOUT'
        : kind === 'unavailable' && error?.reason === 'CLI_SHIM_UNSUPPORTED' ? 'CLI_SHIM_UNSUPPORTED'
          : kind === 'unavailable' || kind === 'denied' ? 'CLI_NOT_EXECUTABLE'
            : 'CLI_FAILED'
  const wrapped = new CodeReviewError(
    code,
    reason,
    error,
  )
  wrapped.kind = kind
  wrapped.command = command
  wrapped.stdout = typeof stdout === 'string' ? stdout : ''
  wrapped.stderr = typeof stderr === 'string' ? stderr : ''
  wrapped.exitCode = typeof error?.code === 'number' ? error.code : null
  wrapped.detail = safeErrorText(error)
  return wrapped
}

/**
 * Injectable command runner. Production uses execFile (never a shell); tests pass
 * their own `runner.run(bin, args, options)` and `which(name)`.
 */
export function createExec(options = {}) {
  const platform = options.platform ?? process.platform
  const pathEnv = options.pathEnv ?? process.env.PATH ?? process.env.Path ?? ''
  const bins = options.bins ?? {}
  const runner = options.runner ?? null
  const customWhich = typeof options.which === 'function' ? options.which : null
  const whichFn = customWhich ?? (name => {
    const found = locateOnPath(binFor(name), { envPath: pathEnv, platform })
    return found !== null && !found.shim
  })
  function binFor(name) {
    const value = bins[name]
    return typeof value === 'string' && value.trim() ? value : name
  }
  function available(name) {
    try {
      return whichFn(name) === true
    } catch {
      return false
    }
  }
  function resolveBin(name) {
    let bin = binFor(name)
    if (!bins[name]) {
      const found = locateOnPath(bin, { envPath: pathEnv, platform })
      if (found) bin = found.path
    }
    return bin
  }
  function unavailableReason(name) {
    if (typeof bins[name] === 'string' && bins[name].trim() && isWindowsShim(bins[name], platform)) {
      return 'CLI_SHIM_UNSUPPORTED'
    }
    try {
      if (whichFn(name) === true) return null
    } catch { /* treat a failing probe as unavailable */ }
    if (!customWhich) {
      const found = locateOnPath(binFor(name), { envPath: pathEnv, platform })
      if (found?.shim) return 'CLI_SHIM_UNSUPPORTED'
    }
    return 'CLI_MISSING'
  }
  function assertRunnable(name, bin, signal) {
    if (!isWindowsShim(bin, platform)) return
    throw makeError(
      name,
      Object.assign(new Error(`${name} is a Windows .cmd/.bat shim; direct execution without a shell is not supported`), {
        code: 'CLI_UNAVAILABLE',
        reason: 'CLI_SHIM_UNSUPPORTED',
      }),
      '', '', signal,
    )
  }
  async function run(name, args, {
    cwd, input, timeoutMs = DEFAULT_TIMEOUT, maxBuffer = LIMITS.outputBytes, signal,
  } = {}) {
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || /[\0\r\n]/.test(arg))) {
      throw new CodeReviewError('INVALID_INPUT', 'INVALID_ARGUMENT')
    }
    if (signal?.aborted) cancelled()
    const bin = resolveBin(name)
    if (typeof runner?.run === 'function') {
      try {
        const result = await runner.run(name, args, { cwd, input, timeoutMs, maxBuffer, signal, bin })
        if (typeof result === 'string') return result
        if (result && typeof result.stdout === 'string') return result.stdout
        return ''
      } catch (error) {
        if (error instanceof CodeReviewError) throw error
        throw makeError(name, error, error?.stdout, error?.stderr, signal)
      }
    }
    assertRunnable(name, bin, signal)
    if (!available(name)) throw makeError(name, Object.assign(new Error(`${name} is not installed`), { code: 'ENOENT' }), '', '', signal)
    return await new Promise((resolve, reject) => {
      let child
      try {
        child = execFile(bin, args, {
          cwd, timeout: Math.max(1000, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT, 15 * 60 * 1000)),
          maxBuffer, encoding: 'utf8', windowsHide: true, shell: false, signal,
        }, (error, stdout, stderr) => {
          if (!error) return resolve(String(stdout ?? ''))
          reject(makeError(name, error, stdout, stderr, signal))
        })
      } catch (error) {
        reject(makeError(name, error, '', '', signal))
        return
      }
      if (input !== undefined && child.stdin) {
        child.stdin.on('error', () => {})
        child.stdin.end(String(input))
      }
    })
  }
  async function runBounded(name, args, {
    cwd, timeoutMs = DEFAULT_TIMEOUT, maxChars = LIMITS.diff, signal,
  } = {}) {
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || /[\0\r\n]/.test(arg))) {
      throw new CodeReviewError('INVALID_INPUT', 'INVALID_ARGUMENT')
    }
    if (signal?.aborted) cancelled()
    const limit = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : LIMITS.diff
    const maxBytes = limit * 4 + 4
    const clipped = value => value.length > limit
      ? { stdout: value.slice(0, limit), truncated: true }
      : { stdout: value, truncated: false }
    const bin = resolveBin(name)
    if (typeof runner?.run === 'function') {
      try {
        const result = await runner.run(name, args, {
          cwd, timeoutMs, maxBuffer: maxBytes, signal, bin,
        })
        return clipped(typeof result === 'string' ? result : result && typeof result.stdout === 'string' ? result.stdout : '')
      } catch (error) {
        if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error?.cause?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          return { stdout: String(error.stdout ?? '').slice(0, limit), truncated: true }
        }
        if (error instanceof CodeReviewError) throw error
        throw makeError(name, error, error?.stdout, error?.stderr, signal)
      }
    }
    assertRunnable(name, bin, signal)
    if (!available(name)) {
      throw makeError(name, Object.assign(new Error(`${name} is not installed`), { code: 'ENOENT' }), '', '', signal)
    }
    return await new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(bin, args, {
          cwd, windowsHide: true, shell: false, signal,
        })
      } catch (error) {
        reject(makeError(name, error, '', '', signal))
        return
      }
      const stdout = []
      const stderr = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let truncated = false
      let timedOut = false
      let settled = false
      const timeout = Math.max(1000, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT, 15 * 60 * 1000))
      const timer = setTimeout(() => {
        timedOut = true
        child.kill()
      }, timeout)
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      const output = () => {
        const text = Buffer.concat(stdout).toString('utf8')
        return text.length > limit ? { stdout: text.slice(0, limit), truncated: true } : { stdout: text, truncated }
      }
      child.stdout?.on('data', chunk => {
        if (settled || truncated) return
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        const remaining = maxBytes - stdoutBytes
        if (buffer.length > remaining) {
          if (remaining > 0) {
            stdout.push(buffer.subarray(0, remaining))
            stdoutBytes += remaining
          }
          truncated = true
          child.kill()
          return
        }
        stdout.push(buffer)
        stdoutBytes += buffer.length
      })
      child.stderr?.on('data', chunk => {
        if (stderrBytes >= 64 * 1024) return
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        const take = Math.min(buffer.length, 64 * 1024 - stderrBytes)
        stderr.push(buffer.subarray(0, take))
        stderrBytes += take
      })
      child.on('error', error => {
        if (truncated) finish(null, output())
        else finish(makeError(name, error, Buffer.concat(stdout).toString('utf8'), Buffer.concat(stderr).toString('utf8'), signal))
      })
      child.on('close', (code, closeSignal) => {
        const stdoutText = Buffer.concat(stdout).toString('utf8')
        const stderrText = Buffer.concat(stderr).toString('utf8')
        if (truncated) return finish(null, output())
        if (timedOut) {
          return finish(makeError(name, Object.assign(new Error(`${name} timed out`), { code: 'ETIMEDOUT', killed: true }), stdoutText, stderrText, signal))
        }
        if (signal?.aborted) {
          return finish(makeError(name, Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }), stdoutText, stderrText, signal))
        }
        if (code === 0) return finish(null, { stdout: stdoutText, truncated: false })
        const failure = Object.assign(new Error(`${name} exited with ${code ?? closeSignal ?? 'signal'}`), { code, killed: false })
        finish(makeError(name, failure, stdoutText, stderrText, signal))
      })
    })
  }
  return { run, runBounded, available, unavailableReason, binFor }
}
