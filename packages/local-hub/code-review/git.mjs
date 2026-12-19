import fs from 'node:fs/promises'
import path from 'node:path'
import { invalid, reviewError } from './errors.mjs'
import { LIMITS, oneLine } from './util.mjs'

const CONTROL = /[\u0000-\u001f\u007f]/
const BASE_CANDIDATES = ['main', 'master', 'origin/main', 'origin/master', 'develop', 'origin/develop']
const MAX_DIFF_CHARS = LIMITS.diff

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
  async function run(workspacePath, args, { signal, timeoutMs = 10_000, maxBuffer = 8 * 1024 * 1024 } = {}) {
    return await exec.run('git', ['-C', workspacePath, ...args], { cwd: workspacePath, signal, timeoutMs, maxBuffer })
  }
  async function tryRun(workspacePath, args, options = {}) {
    try {
      return { ok: true, stdout: await run(workspacePath, args, options), stderr: '' }
    } catch (error) {
      return { ok: false, stdout: error?.stdout ?? '', stderr: error?.stderr ?? '', error }
    }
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
      if (error?.code === 'CLI_MISSING' || error?.code === 'CANCELLED') throw error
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
    const result = await tryRun(workspacePath, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all'], { signal })
    if (!result.ok) return []
    const changes = []
    for (const line of result.stdout.split(/\r?\n/)) {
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

  /**
   * Bounded unified diff for the requested scope. Never invokes an external diff
   * driver, so repository config cannot execute arbitrary programs.
   */
  async function diff(workspacePath, { scope = 'all', base = null, signal } = {}) {
    if (!['all', 'committed', 'uncommitted'].includes(scope)) invalid('INVALID_SCOPE')
    const verifiedBase = scope === 'uncommitted' ? null : await validateBase(workspacePath, base, { signal })
    const head = await hasHead(workspacePath, { signal })
    const common = ['-c', 'core.quotepath=false', '-c', 'core.pager=cat', 'diff', '--no-ext-diff', '--no-color', '--no-textconv']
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
    const result = await tryRun(workspacePath, args, { signal, maxBuffer: 16 * 1024 * 1024 })
    if (!result.ok) {
      if (result.error?.code === 'CLI_MISSING' || result.error?.code === 'CANCELLED') throw result.error
      reviewError('OPERATION_FAILED', 'GIT_DIFF_FAILED')
    }
    let text = result.stdout
    let truncated = false
    if (text.length > MAX_DIFF_CHARS) {
      text = text.slice(0, MAX_DIFF_CHARS)
      truncated = true
    }
    const names = await tryRun(workspacePath, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-ext-diff', '--no-color', ...spec, '--'], { signal, timeoutMs: 5000 })
    const files = names.ok
      ? names.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean).slice(0, 200)
      : []
    return { text, files, truncated, base: verifiedBase ?? defaultBase }
  }

  return {
    resolveWorkspace, branch, changeList, baseCandidates, validateBase, diff, run, tryRun,
    async changedFiles(workspacePath, options) {
      return (await changeList(workspacePath, options)).map(row => row.file)
    },
  }
}
