import fs from 'node:fs/promises'
import path from 'node:path'
import { invalid, reviewError } from './errors.mjs'
import { LIMITS, oneLine } from './util.mjs'

const CONTROL = /[\u0000-\u001f\u007f]/
const BASE_CANDIDATES = ['main', 'master', 'origin/main', 'origin/master', 'develop', 'origin/develop']
const MAX_DIFF_CHARS = LIMITS.diff
const CLI_FAILURES = new Set(['CLI_MISSING', 'CLI_UNAVAILABLE', 'CANCELLED', 'TIMEOUT'])

function samePath(left, right, platform = process.platform) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

async function assertRealDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.length > LIMITS.path
    || /[\u0000-\u001f\u007f]/.test(directory) || /^(?:\\\\|\/\/)/.test(directory) || /^\\\\\?\\/.test(directory)) {
    invalid('INVALID_WORKSPACE_PATH')
  }
  const resolved = path.resolve(directory)
  const root = path.parse(resolved).root
  let cursor = root
  for (const part of resolved.slice(root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    let stat
    try { stat = await fs.lstat(cursor) } catch { invalid('WORKSPACE_NOT_FOUND') }
    if (stat.isSymbolicLink()) invalid('WORKSPACE_SYMLINK')
    if (!stat.isDirectory()) invalid('WORKSPACE_NOT_DIRECTORY')
  }
  return resolved
}

export function createGit({ exec, platform = process.platform } = {}) {
  const commandArgs = (workspacePath, args, configArgs = []) => [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=', ...configArgs, '-C', workspacePath, ...args,
  ]
  async function run(workspacePath, args, { signal, timeoutMs = 10_000, maxBuffer = 8 * 1024 * 1024, configArgs = [] } = {}) {
    return await exec.run('git', commandArgs(workspacePath, args, configArgs), {
      cwd: workspacePath, signal, timeoutMs, maxBuffer,
    })
  }
  async function runBounded(workspacePath, args, { signal, maxChars = MAX_DIFF_CHARS, configArgs = [] } = {}) {
    if (typeof exec.runBounded === 'function') {
      return await exec.runBounded('git', commandArgs(workspacePath, args, configArgs), {
        cwd: workspacePath, signal, timeoutMs: 10_000, maxChars,
      })
    }
    return { stdout: await run(workspacePath, args, { signal, configArgs }), truncated: false }
  }
  async function tryRun(workspacePath, args, options = {}) {
    try {
      return { ok: true, stdout: await run(workspacePath, args, options), stderr: '' }
    } catch (error) {
      return { ok: false, stdout: error?.stdout ?? '', stderr: error?.stderr ?? '', error }
    }
  }

  /**
   * Clean/smudge/process filters are repository-controlled programs. A plain
   * `git diff` runs the clean filter for modified worktree files, so disabling
   * only fsmonitor/external diff is not enough for untrusted repositories.
   * Override every configured filter command (and global attributes) before
   * any command that can hash or diff working-tree content.
   */
  async function disabledFilterArgs(workspacePath, { signal } = {}) {
    const base = ['-c', 'core.attributesFile=']
    const listed = await tryRun(workspacePath, [
      'config', '--name-only', '-z', '--get-regexp', '^filter\\.',
    ], { signal, timeoutMs: 5000 })
    if (!listed.ok) {
      if (CLI_FAILURES.has(listed.error?.code)) throw listed.error
      if (listed.error?.exitCode === 1) return base
      throw listed.error
    }
    const keys = []
    for (const key of listed.stdout.split('\0')) {
      if (!key || !/\.(clean|smudge|process|required)$/.test(key)) continue
      if (!/^filter\.[A-Za-z0-9_.-]+\.(clean|smudge|process|required)$/.test(key)) {
        throw Object.assign(new Error('repository defines an unsafe filter name'), { code: 'EXEC_FAILED' })
      }
      keys.push(key)
    }
    if (keys.length > 256) {
      throw Object.assign(new Error('repository defines too many filters'), { code: 'EXEC_FAILED' })
    }
    for (const key of keys) base.push('-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`)
    return base
  }

  async function resolveWorkspace(inputPath) {
    if (typeof inputPath !== 'string' || inputPath.trim() === '' || inputPath !== inputPath.trim()) invalid('INVALID_WORKSPACE_PATH')
    const requested = await assertRealDirectory(inputPath)
    let gitMarker
    try { gitMarker = await fs.lstat(path.join(requested, '.git')) } catch { invalid('NOT_A_GIT_REPOSITORY') }
    if (gitMarker.isSymbolicLink() || !(gitMarker.isDirectory() || gitMarker.isFile())) invalid('NOT_A_GIT_REPOSITORY')
    let topLevel
    try {
      topLevel = (await run(requested, ['rev-parse', '--show-toplevel'])).trim()
    } catch (error) {
      if (CLI_FAILURES.has(error?.code)) throw error
      invalid('NOT_A_GIT_REPOSITORY')
    }
    if (!topLevel || !path.isAbsolute(topLevel)) invalid('NOT_A_GIT_REPOSITORY')
    const resolvedTop = await assertRealDirectory(topLevel)
    if (!samePath(requested, resolvedTop, platform)) invalid('NOT_A_GIT_REPOSITORY_ROOT')
    return resolvedTop
  }

  async function branch(workspacePath, { signal } = {}) {
    const result = await tryRun(workspacePath, ['rev-parse', '--abbrev-ref', 'HEAD'], { signal })
    if (!result.ok) return 'unknown'
    const name = oneLine(result.stdout, 200)
    return name && !name.startsWith('-') ? name : 'unknown'
  }

  async function changeList(workspacePath, { signal } = {}) {
    let filterArgs
    try { filterArgs = await disabledFilterArgs(workspacePath, { signal }) } catch (error) {
      if (CLI_FAILURES.has(error?.code)) throw error
      reviewError('OPERATION_FAILED', 'GIT_STATUS_FAILED')
    }
    let stdout
    try {
      stdout = await run(workspacePath, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all'], { signal, configArgs: filterArgs })
    } catch (error) {
      if (CLI_FAILURES.has(error?.code)) throw error
      reviewError('OPERATION_FAILED', 'GIT_STATUS_FAILED')
    }
    const changes = []
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length < 4) continue
      const code = line.slice(0, 2)
      let file = line.slice(3).trim()
      if (file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1)
      if (file.includes(' -> ')) file = file.slice(file.lastIndexOf(' -> ') + 4)
      file = file.replace(/\\/g, '/').replace(/^\/+/, '')
      if (!file || file.split('/').some(part => part === '..')) continue
      const status = code.includes('?') ? '?' : code.includes('A') ? 'A' : code.includes('D') ? 'D'
        : code.includes('R') ? 'R' : code.includes('U') ? 'U' : 'M'
      changes.push({ file: file.slice(0, 400), status })
      if (changes.length >= 200) break
    }
    return changes
  }

  async function baseCandidates(workspacePath, { signal } = {}) {
    const found = []
    for (const candidate of BASE_CANDIDATES) {
      const result = await tryRun(workspacePath, ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`], { signal, timeoutMs: 5000 })
      if (result.ok && !found.includes(candidate)) found.push(candidate)
    }
    const parent = await tryRun(workspacePath, ['rev-parse', '--verify', '--end-of-options', 'HEAD~1^{commit}'], { signal, timeoutMs: 5000 })
    if (parent.ok && !found.includes('HEAD~1')) found.push('HEAD~1')
    return found.slice(0, 20)
  }

  async function validateBase(workspacePath, base, { signal } = {}) {
    if (base === undefined || base === null || base === '') return null
    if (typeof base !== 'string' || base.length > 200 || CONTROL.test(base) || base.startsWith('-') || base.includes('..')) {
      invalid('INVALID_BASE')
    }
    const result = await tryRun(workspacePath, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], { signal, timeoutMs: 5000 })
    if (!result.ok) invalid('INVALID_BASE')
    return base
  }

  async function hasHead(workspacePath, { signal } = {}) {
    return (await tryRun(workspacePath, ['rev-parse', '--verify', 'HEAD'], { signal, timeoutMs: 5000 })).ok
  }

  async function untrackedDiff(workspacePath, { signal } = {}) {
    const listed = await tryRun(workspacePath, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'], {
      signal, timeoutMs: 5000, maxBuffer: 1024 * 1024,
    })
    if (!listed.ok) {
      if (CLI_FAILURES.has(listed.error?.code)) throw listed.error
      reviewError('OPERATION_FAILED', 'GIT_DIFF_FAILED')
    }
    const names = listed.stdout.split('\0').filter(Boolean).sort()
    const files = []
    const chunks = []
    let used = 0
    let truncated = names.length > 500
    for (const relative of names.slice(0, 500)) {
      if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' })
      if (!relative || relative.startsWith('/') || relative.split('/').some(part => !part || part === '.' || part === '..')
        || CONTROL.test(relative)) continue
      const full = path.resolve(workspacePath, ...relative.split('/'))
      const within = path.relative(workspacePath, full)
      if (!within || within.startsWith('..') || path.isAbsolute(within)) continue
      let stat
      try { stat = await fs.lstat(full) } catch { continue }
      if (stat.isSymbolicLink() || !stat.isFile()) continue
      const header = `diff --git a/${relative} b/${relative}\nnew file mode 100644\n--- /dev/null\n+++ b/${relative}\n`
      let body
      if (stat.size > 256 * 1024) {
        body = '@@ -0,0 +1,1 @@\n+[untracked file omitted: exceeds 256 KiB]\n'
        truncated = true
        if (used + header.length + body.length > MAX_DIFF_CHARS) { truncated = true; break }
        chunks.push(header + body)
        used += header.length + body.length
        files.push(relative)
        continue
      }
      let bytes
      try { bytes = await fs.readFile(full, signal ? { signal } : undefined) } catch {
        if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' })
        continue
      }
      if (bytes.includes(0)) {
        body = `Binary files /dev/null and b/${relative} differ\n`
      } else {
        const content = bytes.toString('utf8').replace(/\r\n?/g, '\n')
        if (content.length === 0) {
          body = ''
        } else {
          const newline = content.endsWith('\n')
          const lines = content.split('\n')
          if (newline) lines.pop()
          body = `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}\n`
          if (!newline) body += '\\ No newline at end of file\n'
        }
      }
      const chunk = header + body
      if (used + chunk.length > MAX_DIFF_CHARS) { truncated = true; break }
      chunks.push(chunk)
      used += chunk.length
      files.push(relative)
    }
    return { text: chunks.join(''), files: files.slice(0, 200), truncated }
  }

  /**
   * Bounded unified diff for the requested scope. Never invokes an external diff
   * driver, so repository config cannot execute arbitrary programs.
   */
  async function diff(workspacePath, { scope = 'all', base = null, signal } = {}) {
    if (!['all', 'committed', 'uncommitted'].includes(scope)) invalid('INVALID_SCOPE')
    let filterArgs
    try { filterArgs = await disabledFilterArgs(workspacePath, { signal }) } catch (error) {
      if (CLI_FAILURES.has(error?.code)) throw error
      reviewError('OPERATION_FAILED', 'GIT_DIFF_FAILED')
    }
    const verifiedBase = scope === 'uncommitted' ? null : await validateBase(workspacePath, base, { signal })
    const head = await hasHead(workspacePath, { signal })
    const common = ['-c', 'core.quotepath=false', '-c', 'core.pager=cat', 'diff', '--no-ext-diff', '--no-color', '--no-textconv', '--submodule=short']
    let defaultBase = null
    if (!verifiedBase && scope !== 'uncommitted') {
      for (const candidate of ['origin/main', 'main', 'master', 'origin/master', 'develop', 'origin/develop']) {
        const found = await tryRun(workspacePath, ['rev-parse', '--verify', '--end-of-options', `${candidate}^{commit}`], { signal, timeoutMs: 5000 })
        if (found.ok) { defaultBase = candidate; break }
      }
    }
    let spec
    if (scope === 'uncommitted') {
      spec = head ? ['HEAD'] : ['--cached']
    } else if (scope === 'committed') {
      if (verifiedBase) spec = [`${verifiedBase}...HEAD`]
      else if (defaultBase) spec = [`${defaultBase}...HEAD`]
      else if (head && (await tryRun(workspacePath, ['rev-parse', '--verify', '--end-of-options', 'HEAD~1^{commit}'], { signal, timeoutMs: 5000 })).ok) {
        spec = ['HEAD~1...HEAD']
      } else return { text: '', files: [], truncated: false, base: defaultBase }
    } else if (verifiedBase) {
      spec = [verifiedBase]
    } else if (defaultBase) {
      spec = [defaultBase]
    } else if (head) {
      spec = ['HEAD']
    } else {
      spec = ['--cached']
    }
    const args = [...common, ...spec, '--']
   let result
   try {
     result = await runBounded(workspacePath, args, { signal, maxChars: MAX_DIFF_CHARS, configArgs: filterArgs })
   } catch (error) {
      if (CLI_FAILURES.has(error?.code)) throw error
     reviewError('OPERATION_FAILED', 'GIT_DIFF_FAILED')
   }
    const extra = scope === 'uncommitted' || scope === 'all'
      ? await untrackedDiff(workspacePath, { signal })
      : { text: '', files: [], truncated: false }
    let text = result.stdout + (extra.text ? `${result.stdout && !result.stdout.endsWith('\n') ? '\n' : ''}${extra.text}` : '')
   let truncated = result.truncated === true || extra.truncated
    if (text.length > MAX_DIFF_CHARS) {
      text = text.slice(0, MAX_DIFF_CHARS)
      truncated = true
    }
    const names = await tryRun(workspacePath, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-ext-diff', '--no-color', '--submodule=short', ...spec, '--'], { signal, timeoutMs: 5000, configArgs: filterArgs })
    const files = [...(names.ok
      ? names.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean).slice(0, 200)
      : []), ...extra.files].slice(0, 200)
    return { text, files, truncated, base: verifiedBase ?? defaultBase }
  }

  return {
    resolveWorkspace, branch, changeList, baseCandidates, validateBase, diff, run, tryRun,
    async changedFiles(workspacePath, options) {
      return (await changeList(workspacePath, options)).map(row => row.file)
    },
  }
}
