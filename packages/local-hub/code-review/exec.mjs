import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { LIMITS, safeErrorText } from './util.mjs'
import { CodeReviewError, cancelled } from './errors.mjs'

const DEFAULT_TIMEOUT = 30_000
const WINDOWS = process.platform === 'win32'
const WINDOWS_EXTENSIONS = ['.exe', '.com']

function findOnPath(command, envPath = process.env.PATH ?? process.env.Path ?? '') {
  const directories = String(envPath).split(path.delimiter).filter(Boolean)
  const extensions = WINDOWS ? WINDOWS_EXTENSIONS : ['']
  const candidates = command.includes(path.sep) || (WINDOWS && command.includes('/'))
    ? [path.resolve(command)]
    : directories.flatMap(directory => extensions.map(extension => path.join(directory, command + extension)))
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate)
      if (stat.isFile()) return candidate
    } catch { /* not here */ }
  }
  return null
}

function makeError(command, error, stdout, stderr, signal) {
  const kind = error?.code === 'ENOENT' ? 'missing'
    : error?.code === 'ABORT_ERR' || signal?.aborted ? 'aborted'
      : error?.killed || error?.code === 'ETIMEDOUT' ? 'timeout'
        : 'failed'
  const wrapped = new CodeReviewError(
    kind === 'missing' ? 'CLI_MISSING'
      : kind === 'aborted' ? 'CANCELLED'
        : kind === 'timeout' ? 'TIMEOUT'
          : 'EXEC_FAILED',
    kind === 'missing' ? 'CLI_MISSING'
      : kind === 'aborted' ? 'CANCELLED'
        : kind === 'timeout' ? 'CLI_TIMEOUT'
          : 'CLI_FAILED',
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
  const bins = options.bins ?? {}
  const runner = options.runner ?? null
  const whichFn = options.which ?? (name => findOnPath(binFor(name)) !== null)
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
  async function run(name, args, {
    cwd, input, timeoutMs = DEFAULT_TIMEOUT, maxBuffer = LIMITS.outputBytes, signal,
  } = {}) {
    if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || /[\0\r\n]/.test(arg))) {
      throw new CodeReviewError('INVALID_INPUT', 'INVALID_ARGUMENT')
    }
    if (signal?.aborted) cancelled()
    let bin = binFor(name)
    if (!bins[name]) {
      const found = findOnPath(bin)
      if (found) bin = found
    }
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
    if (!available(name)) throw makeError(name, Object.assign(new Error(`${name} is not installed`), { code: 'ENOENT' }), '', '', signal)
    return await new Promise((resolve, reject) => {
      const child = execFile(bin, args, {
        cwd, timeout: Math.max(1000, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT, 15 * 60 * 1000)),
        maxBuffer, encoding: 'utf8', windowsHide: true, shell: false, signal,
      }, (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout ?? ''))
        reject(makeError(name, error, stdout, stderr, signal))
      })
      if (input !== undefined && child.stdin) {
        child.stdin.on('error', () => {})
        child.stdin.end(String(input))
      }
    })
  }
  return { run, available, binFor }
}
