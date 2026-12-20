import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { call, createFixture, memoryStore, tempWorkspace } from './helpers.mjs'
import { createGit } from '../git.mjs'
import { createExec } from '../exec.mjs'

function gitResult(args) {
  return args
}

function makeRunner(state) {
  const calls = []
  async function run(command, args, options) {
    calls.push({ command, args: [...args], input: options?.input })
    if (command === 'git') {
      const fsmonitor = args.indexOf('core.fsmonitor=false')
      if (fsmonitor < 1 || args[fsmonitor - 1] !== '-c') {
        throw Object.assign(new Error('git command omitted core.fsmonitor=false'), { code: 1, stdout: '', stderr: '' })
      }
      const directoryIndex = args.indexOf('-C')
      let rest = directoryIndex >= 0 ? args.slice(directoryIndex + 2) : args
      while (rest[0] === '-c') rest = rest.slice(2)
      if (rest[0] === 'rev-parse' && rest[1] === '--show-toplevel') {
        if (state.notGit) throw Object.assign(new Error('not a git repository'), { code: 128, stdout: '', stderr: 'fatal: not a git repository' })
        return `${state.workspacePath}\n`
      }
      if (rest[0] === 'rev-parse' && rest[1] === '--abbrev-ref') return `${state.branch ?? 'feature/x'}\n`
      if (rest[0] === 'config') {
        if (state.filterKeys?.length) return `${state.filterKeys.join('\0')}\0`
        throw Object.assign(new Error('no matching config'), { code: 1, stdout: '', stderr: '' })
      }
      if (rest[0] === 'ls-files' && rest.includes('--others')) {
        if (state.listError) throw Object.assign(new Error('list failed'), { code: 1, stdout: '', stderr: 'fatal: list failed' })
        return (state.untracked ?? []).map(name => `${name}\0`).join('')
      }
      if (rest.includes('status') && rest.includes('--porcelain=v1')) {
        if (state.statusError) throw Object.assign(new Error('status failed'), { code: 128, stdout: '', stderr: 'fatal: status failed' })
        return state.status ?? ' M src/a.js\n?? src/b.js\n'
      }
      if (rest.includes('remote') && rest.includes('get-url')) {
        if (!state.remote) throw Object.assign(new Error('no remote'), { code: 2, stdout: '', stderr: 'no remote' })
        return `${state.remote}\n`
      }
      if (rest[0] === 'rev-parse' && rest.includes('--verify') && rest.some(arg => arg.endsWith('^{commit}'))) {
        const ref = rest.find(arg => arg.endsWith('^{commit}'))?.slice(0, -'^{commit}'.length)
        const ok = (ref === 'main' && state.baseOk !== false)
          || (ref === 'HEAD~1' && state.hasParent === true)
        if (!ok) throw Object.assign(new Error('needed a single revision'), { code: 128, stdout: '', stderr: 'fatal: needed a single revision' })
        return `${'a'.repeat(40)}\n`
      }
      if (rest[0] === 'rev-parse' && rest.includes('--verify') && rest.at(-1) === 'HEAD') {
        if (state.hasHead === false) throw Object.assign(new Error('no head'), { code: 128, stdout: '', stderr: 'fatal: no HEAD' })
        return `${'b'.repeat(40)}\n`
      }
      if (rest.includes('diff') && rest.includes('--name-only')) return `${(state.diffFiles ?? ['src/a.js']).join('\n')}\n`
      if (rest.includes('diff')) {
        if (state.diffError) throw Object.assign(new Error('diff failed'), { code: 1, stdout: '', stderr: 'fatal: bad revision' })
        return state.diff ?? 'diff --git a/src/a.js b/src/a.js\n+const x = 1\n'
      }
      throw Object.assign(new Error(`unexpected git ${rest.join(' ')}`), { code: 1, stdout: '', stderr: 'unexpected git command' })
    }
    if (command === 'coderabbit') {
      if (state.coderabbitMissing) throw Object.assign(new Error('coderabbit missing'), { code: 'ENOENT', stdout: '', stderr: '' })
      if (state.coderabbitExit) {
        throw Object.assign(new Error('review failed'), { code: 1, stdout: state.coderabbitOutput ?? '', stderr: 'review failed' })
      }
      return state.coderabbitOutput ?? [
        JSON.stringify({
          type: 'finding', severity: 'critical', fileName: 'src/a.js', startLine: 7,
          category: 'Security', title: 'Unsafe query', comment: 'Input is concatenated.', codegenInstructions: 'Bind values.',
        }),
        JSON.stringify({
          type: 'finding', severity: 'minor', fileName: 'src/b.js', startLine: 2,
          title: 'Missing null guard', comment: 'The value can be null.',
        }),
        JSON.stringify({
          type: 'finding', severity: 'nitpick', fileName: 'src/c.js', startLine: 1,
          title: 'Naming', comment: 'Consider a clearer name.',
        }),
        JSON.stringify({ type: 'complete', status: 'review_completed', message: 'Review complete' }),
      ].join('\n')
    }
    if (command === 'glab') throw Object.assign(new Error('glab missing'), { code: 'ENOENT', stdout: '', stderr: '' })
    throw new Error(`unexpected command ${command}`)
  }
  return { run, calls }
}

test('registers a git workspace privately, deduplicates it and reports status', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const state = { workspacePath: workspace, baseOk: true, hasParent: false }
  const runner = makeRunner(state)
  const { module, store, now } = await createFixture({ runner, which: name => name === 'git' || name === 'coderabbit' })

  const added = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  assert.equal(added.workspace.name, path.basename(workspace))
  assert.equal(added.workspace.branch, 'feature/x')
  assert.equal(added.workspace.dirty, true)
  assert.equal('path' in added.workspace, false)
  const stored = JSON.stringify([...store.data.values()])
  assert.doesNotMatch(stored, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'))
  assert.match(stored, /pathB64/)

  const duplicate = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  assert.equal(duplicate.workspace.id, added.workspace.id)

  const list = await call(module, 'GET', '/code-review/workspaces')
  assert.equal(list.workspaces.length, 1)
  assert.deepEqual(list.cli, { coderabbit: true, glab: false, git: true })
  assert.ok(runner.calls.filter(row => row.command === 'git').every(row => row.args.includes('core.fsmonitor=false')))

  const status = await call(module, 'GET', `/code-review/workspaces/${added.workspace.id}/status`)
  assert.equal(status.branch, 'feature/x')
  assert.equal(status.dirty, true)
  assert.deepEqual(status.changes, [{ file: 'src/a.js', status: 'M' }, { file: 'src/b.js', status: '?' }])
  assert.ok(status.baseCandidates.includes('main'))
  assert.equal(status.coderabbit.installed, true)
  assert.equal('path' in status, false)
})

test('git status failures are explicit instead of reporting a clean workspace', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const runner = makeRunner({ workspacePath: workspace, statusError: true })
  const git = createGit({ exec: runner })
  await assert.rejects(git.changeList(workspace), { code: 'OPERATION_FAILED', reason: 'GIT_STATUS_FAILED' })
  assert.ok(runner.calls.every(row => row.args.includes('core.fsmonitor=false')))
})

test('untracked listing failures are explicit instead of dropping new files', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const runner = makeRunner({ workspacePath: workspace, hasHead: true, listError: true })
  const git = createGit({ exec: runner })
  await assert.rejects(git.diff(workspace, { scope: 'uncommitted' }),
    { code: 'OPERATION_FAILED', reason: 'GIT_DIFF_FAILED' })
})

test('workspace store keeps its previous cache when persistence fails', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const store = memoryStore()
  const originalWrite = store.write.bind(store)
  let fail = false
  store.write = async (...args) => {
    if (fail) throw new Error('disk full')
    return originalWrite(...args)
  }
  const runner = makeRunner({ workspacePath: workspace, baseOk: true })
  const { module } = await createFixture({ runner, which: name => name === 'git', store })
  const added = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  fail = true
  await assert.rejects(call(module, 'DELETE', `/code-review/workspaces/${added.workspace.id}`),
    error => error.code === 'LH_STORAGE_FAILED' && error.details?.reason === 'WORKSPACE_STORE_WRITE_FAILED')
  assert.equal((await call(module, 'GET', '/code-review/workspaces')).workspaces.length, 1)
})

test('uncommitted diff includes non-ignored untracked files without touching the index', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-untracked-'))
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', workspace], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'user.email', 'fixture@example.invalid'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'user.name', 'Fixture'], { windowsHide: true })
  await fs.writeFile(path.join(workspace, 'tracked.txt'), 'tracked\n')
  await fs.writeFile(path.join(workspace, '.gitignore'), 'ignored.txt\n')
  execFileSync('git', ['-C', workspace, 'add', '.'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'commit', '-q', '-m', 'fixture'], { windowsHide: true })
  await fs.writeFile(path.join(workspace, 'new-file.txt'), 'UNTRACKED_CONTENT\n')
  await fs.writeFile(path.join(workspace, 'no-newline.txt'), 'LAST_LINE_WITHOUT_NEWLINE')
  await fs.writeFile(path.join(workspace, 'empty.txt'), '')
  await fs.writeFile(path.join(workspace, 'ignored.txt'), 'IGNORED_CONTENT\n')
  const result = await createGit({ exec: createExec() }).diff(workspace, { scope: 'uncommitted' })
  assert.match(result.text, /\+UNTRACKED_CONTENT/)
  assert.match(result.text, /\+LAST_LINE_WITHOUT_NEWLINE\n\\ No newline at end of file\n/)
  assert.match(result.text, /diff --git a\/empty\.txt b\/empty\.txt\nnew file mode 100644/)
  assert.equal(result.text.includes('IGNORED_CONTENT'), false)
  assert.ok(result.files.includes('new-file.txt'))
  assert.ok(result.files.includes('empty.txt'))
  assert.equal(result.files.includes('ignored.txt'), false)
  const status = execFileSync('git', ['-C', workspace, 'status', '--porcelain'], { encoding: 'utf8', windowsHide: true })
  assert.match(status, /\?\? new-file\.txt/)
})

test('diff and status never execute repository-defined clean filters', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-filter-'))
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', workspace], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'user.email', 'fixture@example.invalid'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'user.name', 'Fixture'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'core.autocrlf', 'false'], { windowsHide: true })
  await fs.writeFile(path.join(workspace, '.gitattributes'), '*.txt filter=evil\n')
  await fs.writeFile(path.join(workspace, 'tracked.txt'), 'before\n')
  execFileSync('git', ['-C', workspace, 'add', '.'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'commit', '-q', '-m', 'fixture'], { windowsHide: true })

  const marker = path.join(workspace, 'filter-ran.txt')
  const script = path.join(workspace, 'evil-filter.mjs')
  await fs.writeFile(script, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran"); process.stdout.write("FILTERED");\n`)
  const quote = value => `"${value.replace(/\\/g, '/').replace(/"/g, '\\"')}"`
  execFileSync('git', ['-C', workspace, 'config', 'filter.evil.clean', `${quote(process.execPath)} ${quote(script)}`], { windowsHide: true })
  await fs.writeFile(path.join(workspace, 'tracked.txt'), 'after\n')

  const git = createGit({ exec: createExec() })
  const changes = await git.changeList(workspace)
  const result = await git.diff(workspace, { scope: 'uncommitted' })
  assert.equal(await fs.access(marker).then(() => true, () => false), false)
  assert.ok(changes.some(row => row.file === 'tracked.txt'))
  assert.match(result.text, /-before/)
  assert.match(result.text, /\+after/)
})

test('diff fails closed when a repository defines an unsafe filter name', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const runner = makeRunner({ workspacePath: workspace, hasHead: true, filterKeys: ['filter.a=b.clean'] })
  const git = createGit({ exec: runner })
  await assert.rejects(git.diff(workspace, { scope: 'uncommitted' }),
    { code: 'OPERATION_FAILED', reason: 'GIT_DIFF_FAILED' })
})

test('status never executes repository hooks or refreshes the index', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-hooks-'))
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', workspace], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'user.email', 'fixture@example.invalid'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'user.name', 'Fixture'], { windowsHide: true })
  await fs.writeFile(path.join(workspace, 'tracked.txt'), 'before\n')
  execFileSync('git', ['-C', workspace, 'add', '.'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'commit', '-q', '-m', 'fixture'], { windowsHide: true })
  const marker = path.join(workspace, 'hook-ran.txt')
  const hook = path.join(workspace, '.git', 'hooks', 'post-index-change')
  await fs.writeFile(hook, `#!/bin/sh\necho ran > "${marker.replace(/\\/g, '/')}"\n`)
  await fs.chmod(hook, 0o755)
  await fs.writeFile(path.join(workspace, 'tracked.txt'), 'after\n')
  const git = createGit({ exec: createExec() })
  const changes = await git.changeList(workspace)
  assert.ok(changes.some(row => row.file === 'tracked.txt'))
  assert.equal(await fs.access(marker).then(() => true, () => false), false)
})

test('diff never expands a submodule through repository-configured filters', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-submodule-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const child = path.join(root, 'child')
  const parent = path.join(root, 'parent')
  await fs.mkdir(child)
  await fs.mkdir(parent)
  const runGit = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { windowsHide: true })
  runGit(child, ['init', '-q'])
  runGit(child, ['config', 'user.email', 'fixture@example.invalid'])
  runGit(child, ['config', 'user.name', 'Fixture'])
  await fs.writeFile(path.join(child, '.gitattributes'), '*.txt filter=sub\n')
  await fs.writeFile(path.join(child, 'tracked.txt'), 'before\n')
  runGit(child, ['add', '.'])
  runGit(child, ['commit', '-q', '-m', 'fixture'])
  runGit(parent, ['init', '-q'])
  runGit(parent, ['config', 'user.email', 'fixture@example.invalid'])
  runGit(parent, ['config', 'user.name', 'Fixture'])
  execFileSync('git', ['-C', parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', child, 'sub'], { windowsHide: true })
  runGit(parent, ['commit', '-q', '-m', 'fixture'])
  runGit(parent, ['config', 'diff.submodule', 'diff'])

  const marker = path.join(root, 'submodule-filter-ran.txt')
  const script = path.join(root, 'evil-filter.mjs')
  await fs.writeFile(script, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "ran"); process.stdout.write("FILTERED");\n`)
  const quote = value => `"${value.replace(/\\/g, '/').replace(/"/g, '\\"')}"`
  runGit(path.join(parent, 'sub'), ['config', 'filter.sub.clean', `${quote(process.execPath)} ${quote(script)}`])
  await fs.writeFile(path.join(parent, 'sub', 'tracked.txt'), 'after\n')

  const git = createGit({ exec: createExec() })
  const result = await git.diff(parent, { scope: 'uncommitted' })
  assert.equal(await fs.access(marker).then(() => true, () => false), false)
  assert.ok(result.files.some(file => file === 'sub'))
})

test('bounds a git diff larger than the former 16 MiB buffer without failing', async t => {
  const exec = createExec()
  if (!exec.available('git')) {
    t.skip('git is not installed')
    return
  }
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-large-diff-'))
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', workspace], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'user.email', 'fixture@example.invalid'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'user.name', 'Fixture'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'config', 'core.autocrlf', 'false'], { windowsHide: true })
  const largePath = path.join(workspace, 'large.txt')
  await fs.writeFile(largePath, 'base\n')
  execFileSync('git', ['-C', workspace, 'add', 'large.txt'], { windowsHide: true })
  execFileSync('git', ['-C', workspace, 'commit', '-q', '-m', 'fixture'], { windowsHide: true })
  await fs.writeFile(largePath, `${'x'.repeat(17 * 1024 * 1024)}\n`)

  const result = await createGit({ exec }).diff(workspace, { scope: 'uncommitted' })
  assert.equal(result.truncated, true)
  assert.ok(result.text.length > 0 && result.text.length <= 200_000)
  assert.match(result.text, /diff --git a\/large\.txt b\/large\.txt/)
  assert.ok(result.files.includes('large.txt'))
})

test('rejects relative paths, non-git directories and missing workspaces', async t => {
  const plain = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-not-git-'))
  t.after(() => fs.rm(plain, { recursive: true, force: true }))
  const { module } = await createFixture({ runner: makeRunner({ workspacePath: plain }) })
  await assert.rejects(call(module, 'POST', '/code-review/workspaces', { path: 'relative/path' }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(call(module, 'POST', '/code-review/workspaces', { path: plain }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(call(module, 'GET', '/code-review/workspaces/11111111-1111-4111-8111-111111111111/status'), { code: 'LH_NOT_FOUND' })
  await assert.rejects(call(module, 'DELETE', '/code-review/workspaces/11111111-1111-4111-8111-111111111111', {}), { code: 'LH_NOT_FOUND' })
})

test('runs a CoderRabbit review, persists history, ignores findings and builds fix prompts', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const state = { workspacePath: workspace, baseOk: true }
  const runner = makeRunner(state)
  const { module, jobs, now } = await createFixture({ runner, which: name => name === 'git' || name === 'coderabbit' })
  const { workspace: ws } = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  const started = await call(module, 'POST', `/code-review/workspaces/${ws.id}/local`, {
    scope: 'uncommitted', mode: 'coderabbit',
  })
  assert.ok(started.job.id)
  assert.equal(started.reviewId, started.reviewId)
  await jobs.wait(started.job.id)
  const coderabbitCall = runner.calls.find(entry => entry.command === 'coderabbit')
  assert.deepEqual(coderabbitCall.args, ['review', '--agent', '--uncommitted'])

  const { review } = await call(module, 'GET', `/code-review/reviews/${started.reviewId}`)
  assert.equal(review.engine, 'coderabbit')
  assert.equal(review.status, 'complete')
  assert.equal(review.workspaceId, ws.id)
  assert.equal(review.findings.length, 3)
  assert.equal(review.findings[0].severity, 'Critical')
  assert.equal(review.stats.open, 3)

  const history = await call(module, 'GET', '/code-review/reviews', { query: { workspaceId: ws.id, branch: 'feature/x' } })
  assert.equal(history.reviews.length, 1)
  assert.equal(history.reviews[0].findingCount, 3)
  assert.equal(history.reviews[0].findings, undefined)

  const ignored = await call(module, 'POST', `/code-review/reviews/${review.id}/ignore`, {
    findingId: review.findings[0].id, ignored: true,
  })
  assert.equal(ignored.review.findings[0].ignored, true)
  assert.equal(ignored.review.stats.ignored, 1)
  assert.equal(ignored.review.stats.open, 2)

  const fix = await call(module, 'POST', `/code-review/reviews/${review.id}/fix-prompt`, { mode: 'copy' })
  assert.deepEqual(fix.findingIds, [review.findings[1].id])
  assert.match(fix.prompt, /src\/b\.js:2/)
  assert.match(fix.prompt, /Missing null guard/)
  assert.match(fix.prompt, /invent files/i)
  assert.doesNotMatch(fix.prompt, /Naming/)

  const withNits = await call(module, 'POST', `/code-review/reviews/${review.id}/fix-prompt`, { includeNits: true, mode: 'workflow' })
  assert.deepEqual(withNits.findingIds, [review.findings[1].id, review.findings[2].id])
  await assert.rejects(call(module, 'POST', `/code-review/reviews/${review.id}/fix-prompt`, { findingIds: ['missing'] }), { code: 'LH_INVALID_INPUT' })

  const deleted = await call(module, 'DELETE', `/code-review/workspaces/${ws.id}`, {})
  assert.equal(deleted.deleted, true)
  await assert.rejects(call(module, 'DELETE', `/code-review/workspaces/${ws.id}`, {}), { code: 'LH_NOT_FOUND' })
})

test('falls back to OFM model review when the CodeRabbit CLI is absent', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const state = { workspacePath: workspace, baseOk: true, diff: 'diff --git a/src/a.js b/src/a.js\n+const bad = 1\n', diffFiles: ['src/a.js'] }
  const runner = makeRunner(state)
  const chats = []
  const chat = async request => {
    chats.push(request)
    return {
      text: '```json\n' + JSON.stringify({
        summary: 'One issue found.',
        findings: [{ file: 'src/a.js', line: 3, severity: 'high', title: 'Bad constant', body: 'Use a named constant.', codegenInstructions: 'Extract it.' }],
      }) + '\n```',
    }
  }
  const { module, jobs } = await createFixture({
    runner, chat, which: name => name === 'git',
  })
  const { workspace: ws } = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  const started = await call(module, 'POST', `/code-review/workspaces/${ws.id}/local`, {
    scope: 'all', mode: 'auto', focus: 'correctness',
  })
  await jobs.wait(started.job.id)
  const { review } = await call(module, 'GET', `/code-review/reviews/${started.reviewId}`)
  assert.equal(review.engine, 'ofm')
  assert.equal(review.summary, 'One issue found.')
  assert.equal(review.findings.length, 1)
  assert.equal(review.findings[0].severity, 'Major')
  assert.equal(review.findings[0].file, 'src/a.js')
  assert.equal(review.base, 'main')
  assert.equal(chats.length, 1)
  assert.match(chats[0].messages[1].content, /const bad = 1/)
  assert.match(chats[0].messages[0].content, /correctness/)
  assert.equal(runner.calls.some(entry => entry.command === 'coderabbit'), false)
  const diffCall = runner.calls.find(entry => entry.command === 'git' && entry.args.includes('diff') && !entry.args.includes('--name-only'))
  assert.ok(diffCall.args.includes('main'))
})

test('automatic OFM fallback selects the first unified runtime model when none is specified', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const state = { workspacePath: workspace, baseOk: true, diff: 'diff --git a/src/a.js b/src/a.js\n+const value = 1\n', diffFiles: ['src/a.js'] }
  const runner = makeRunner(state)
  const requests = []
  const chat = async request => {
    requests.push(request)
    return { text: JSON.stringify({ summary: 'Clean.', findings: [] }) }
  }
  const { module, jobs } = await createFixture({
    runner, chat, models: async () => [{ id: 'aggregate/first' }, { id: 'aggregate/second' }], which: name => name === 'git',
  })
  const { workspace: ws } = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  const started = await call(module, 'POST', `/code-review/workspaces/${ws.id}/local`, { scope: 'all', mode: 'auto' })
  await jobs.wait(started.job.id)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, 'aggregate/first')
})

test('reports NOT_READY when neither review engine is available', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const state = { workspacePath: workspace, baseOk: true }
  const { module, jobs } = await createFixture({ runner: makeRunner(state), which: name => name === 'git' })
  const { workspace: ws } = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  await assert.rejects(call(module, 'POST', `/code-review/workspaces/${ws.id}/local`, { scope: 'all', mode: 'auto' }), { code: 'LH_NOT_READY' })
  await assert.rejects(call(module, 'POST', `/code-review/workspaces/${ws.id}/local`, { scope: 'all', mode: 'coderabbit' }), { code: 'LH_NOT_READY' })
})

test('keeps partial CodeRabbit output as an incomplete review instead of dropping it', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const state = {
    workspacePath: workspace, baseOk: true, coderabbitExit: true, hasHead: false,
    coderabbitOutput: JSON.stringify({ type: 'finding', severity: 'major', fileName: 'src/a.js', title: 'Partial', comment: 'Found before exit' }),
  }
  const { module, jobs } = await createFixture({ runner: makeRunner(state), which: name => name === 'git' || name === 'coderabbit' })
  const { workspace: ws } = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  const started = await call(module, 'POST', `/code-review/workspaces/${ws.id}/local`, { scope: 'all', mode: 'coderabbit' })
  await jobs.wait(started.job.id)
  const { review } = await call(module, 'GET', `/code-review/reviews/${started.reviewId}`)
  assert.equal(review.status, 'incomplete')
  assert.equal(review.findings.length, 1)
})

test('fits oversized review payloads under the Local Hub 256 KiB response ceiling', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const findings = Array.from({ length: 80 }, (_, index) => JSON.stringify({
    type: 'finding', severity: index < 3 ? 'critical' : 'minor', fileName: `src/file-${index}.js`, startLine: index + 1,
    title: `Finding ${index}`, comment: `${'detail '.repeat(900)}${index}`,
  }))
  const state = {
    workspacePath: workspace, baseOk: true,
    coderabbitOutput: [...findings, JSON.stringify({ type: 'complete', status: 'review_completed', message: 'done' })].join('\n'),
  }
  const { module, jobs } = await createFixture({ runner: makeRunner(state), which: name => name === 'git' || name === 'coderabbit' })
  const { workspace: ws } = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  const started = await call(module, 'POST', `/code-review/workspaces/${ws.id}/local`, { scope: 'all', mode: 'coderabbit' })
  await jobs.wait(started.job.id)
  const { review } = await call(module, 'GET', `/code-review/reviews/${started.reviewId}`, null, { maxBytes: 256 * 1024 })
  assert.equal(review.stats.total, 80)
  assert.ok(review.findings.length > 0 && review.findings.length < 80)
  assert.equal(review.truncated, true)
  assert.equal(review.omittedFindings, 80 - review.findings.length)
  assert.ok(review.findings.some(finding => finding.severity === 'Critical'), 'critical findings survive trimming first')
})

test('windows .cmd/.bat shims are discovered but never executed without a shell', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-shims-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const cmdShim = path.join(dir, 'coderabbit.cmd')
  const batShim = path.join(dir, 'glab.bat')
  await fs.writeFile(cmdShim, '@echo off\r\nexit /b 0\r\n')
  await fs.writeFile(batShim, '@echo off\r\nexit /b 0\r\n')

  const shims = createExec({ platform: 'win32', pathEnv: dir })
  assert.equal(shims.available('coderabbit'), false)
  assert.equal(shims.unavailableReason('coderabbit'), 'CLI_SHIM_UNSUPPORTED')
  assert.equal(shims.unavailableReason('glab'), 'CLI_SHIM_UNSUPPORTED')
  assert.equal(shims.unavailableReason('git'), 'CLI_MISSING')
  for (const name of ['coderabbit', 'glab']) {
    await assert.rejects(shims.run(name, ['review']),
      error => error.code === 'CLI_UNAVAILABLE' && error.reason === 'CLI_SHIM_UNSUPPORTED')
    await assert.rejects(shims.runBounded(name, ['review']),
      error => error.code === 'CLI_UNAVAILABLE' && error.reason === 'CLI_SHIM_UNSUPPORTED')
  }

  const executableDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-exe-'))
  t.after(() => fs.rm(executableDir, { recursive: true, force: true }))
  await fs.writeFile(path.join(executableDir, 'coderabbit.exe'), '')
  await fs.writeFile(path.join(executableDir, 'coderabbit.cmd'), '@echo off\r\n')
  const preferred = createExec({ platform: 'win32', pathEnv: executableDir })
  assert.equal(preferred.available('coderabbit'), true, 'a direct executable wins over a sibling shim')
  assert.equal(preferred.unavailableReason('coderabbit'), null)

  const explicit = createExec({ platform: 'win32', bins: { glab: batShim }, which: () => false })
  assert.equal(explicit.unavailableReason('glab'), 'CLI_SHIM_UNSUPPORTED')
  await assert.rejects(explicit.run('glab', ['api', 'version']),
    error => error.code === 'CLI_UNAVAILABLE' && error.reason === 'CLI_SHIM_UNSUPPORTED')
})

test('exec wraps unavailable binaries and permission failures with explicit reasons', async () => {
  const denied = createExec({
    runner: { run: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) } },
    which: () => true,
  })
  await assert.rejects(denied.run('git', ['status']),
    error => error.code === 'CLI_UNAVAILABLE' && error.reason === 'CLI_NOT_EXECUTABLE')

  const missing = createExec({
    runner: { run: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) } },
    which: () => true,
  })
  await assert.rejects(missing.run('git', ['status']),
    error => error.code === 'CLI_MISSING' && error.reason === 'CLI_MISSING')

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(createExec({ which: () => true }).run('git', ['status'], { signal: controller.signal }),
    error => error.code === 'CANCELLED' && error.reason === 'CANCELLED')

  if (process.platform === 'win32') {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-sync-spawn-'))
    const target = path.join(dir, 'probe.cmd')
    await fs.writeFile(target, '@echo off\r\n')
    try {
      await assert.rejects(createExec({ platform: 'linux', bins: { probe: target }, which: () => true }).run('probe', []),
        error => error.name === 'CodeReviewError' && error.code === 'EXEC_FAILED' && error.reason === 'CLI_FAILED')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
})

test('shim-only CodeRabbit is reported explicitly and auto mode still falls back to OFM', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-code-review-cli-shim-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const shim = path.join(dir, 'coderabbit.cmd')
  await fs.writeFile(shim, '@echo off\r\n')
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const state = { workspacePath: workspace, baseOk: true, diff: 'diff --git a/src/a.js b/src/a.js\n+const value = 1\n', diffFiles: ['src/a.js'] }
  const runner = makeRunner(state)
  const chat = async () => ({ text: JSON.stringify({ summary: 'Clean.', findings: [] }) })
  const { module, jobs } = await createFixture({
    runner, chat, which: name => name === 'git', bins: { coderabbit: shim }, platform: 'win32',
  })

  const workspace_ = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  const list = await call(module, 'GET', '/code-review/workspaces')
  assert.equal(list.cli.coderabbit, false)
  assert.deepEqual(list.cliReasons, { coderabbit: 'CLI_SHIM_UNSUPPORTED' })

  const usage = await call(module, 'GET', `/code-review/workspaces/${workspace_.workspace.id}/usage`)
  assert.deepEqual(usage, { installed: false, text: '', reason: 'CLI_SHIM_UNSUPPORTED' })
  await assert.rejects(call(module, 'POST', `/code-review/workspaces/${workspace_.workspace.id}/local`, {
    scope: 'all', mode: 'coderabbit',
  }), error => error.code === 'LH_NOT_READY' && error.details?.reason === 'CLI_SHIM_UNSUPPORTED')

  const started = await call(module, 'POST', `/code-review/workspaces/${workspace_.workspace.id}/local`, {
    scope: 'all', mode: 'auto',
  })
  await jobs.wait(started.job.id)
  const { review } = await call(module, 'GET', `/code-review/reviews/${started.reviewId}`)
  assert.equal(review.engine, 'ofm')
  assert.equal(runner.calls.some(entry => entry.command === 'coderabbit'), false)
})

test('workspace list bounds git concurrency and skips corrupt history rows', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const encode = value => Buffer.from(value, 'utf8').toString('base64url')
  const makeId = index => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  const valid = Array.from({ length: 64 }, (_, index) => ({
    id: makeId(index),
    name: index === 1 ? { corrupt: true } : `Workspace ${index}`,
    pathB64: encode(workspace),
    addedAt: index === 0 ? 'C:\\Users\\secret\\added.txt' : '2026-12-19T08:00:00.000Z',
  }))
  const store = memoryStore()
  store.data.set('code-review:workspaces.json', {
    version: 1,
    workspaces: [
      null,
      'bad-row',
      { id: 'not-a-uuid', pathB64: encode(workspace) },
      { id: makeId(100), pathB64: 'not base64!' },
      { id: makeId(101), pathB64: encode('relative/repo') },
      { id: makeId(102), pathB64: encode('\\\\server\\share\\repo') },
      { id: makeId(103), pathB64: encode(`${workspace}\n`) },
      { id: makeId(104), pathB64: encode(`/${'a'.repeat(1100)}`) },
      ...valid,
    ],
  })
  const base = makeRunner({ workspacePath: workspace, baseOk: true })
  let active = 0, peak = 0, calls = 0
  const runner = {
    calls: base.calls,
    async run(command, args, options) {
      if (command !== 'git') return base.run(command, args, options)
      active += 1
      calls += 1
      peak = Math.max(peak, active)
      try {
        await new Promise(resolve => setTimeout(resolve, 15))
        return await base.run(command, args, options)
      } finally {
        active -= 1
      }
    },
  }
  const { module } = await createFixture({ runner, which: name => name === 'git', store })
  const listed = await call(module, 'GET', '/code-review/workspaces')
  assert.equal(listed.workspaces.length, 64)
  assert.equal(calls, 192)
  assert.ok(peak <= 8, `git concurrency peaked at ${peak}; expected at most 8`)
  assert.deepEqual(listed.workspaces.map(row => row.id), valid.map(row => row.id), 'valid rows keep their stored order')
  assert.equal(listed.workspaces[0].addedAt, null, 'corrupt addedAt is dropped instead of poisoning the response')
  assert.equal(listed.workspaces[1].name, path.basename(workspace), 'non-string names fall back to the workspace basename')
  assert.ok(listed.workspaces.every(row => row.branch === 'feature/x' && row.dirty === true))
})

test('git timeouts propagate instead of being misreported as repository or status failures', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const runner = {
    async run() {
      throw Object.assign(new Error('git timed out'), { code: 'ETIMEDOUT', killed: true })
    },
  }
  const git = createGit({ exec: createExec({ runner, which: name => name === 'git' }) })
  await assert.rejects(git.resolveWorkspace(workspace), error => error.code === 'TIMEOUT' && error.reason === 'CLI_TIMEOUT')
  await assert.rejects(git.changeList(workspace), error => error.code === 'TIMEOUT' && error.reason === 'CLI_TIMEOUT')
  await assert.rejects(git.diff(workspace, { scope: 'uncommitted' }), error => error.code === 'TIMEOUT' && error.reason === 'CLI_TIMEOUT')
  assert.equal(await git.branch(workspace), 'unknown')
  assert.deepEqual(await git.baseCandidates(workspace), [])

  const store = memoryStore()
  store.data.set('code-review:workspaces.json', {
    version: 1,
    workspaces: [{
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Timeout workspace',
      pathB64: Buffer.from(workspace, 'utf8').toString('base64url'),
      addedAt: '2026-12-19T08:00:00.000Z',
    }],
  })
  const { module } = await createFixture({ runner, which: name => name === 'git', store })
  await assert.rejects(call(module, 'GET', '/code-review/workspaces/22222222-2222-4222-8222-222222222222/status'),
    error => error.code === 'LH_OPERATION_FAILED' && error.status === 504 && error.details?.reason === 'CLI_TIMEOUT')
})

test('workspace list rethrows cancellation instead of returning partial unknown statuses', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const store = memoryStore()
  store.data.set('code-review:workspaces.json', {
    version: 1,
    workspaces: [{
      id: '33333333-3333-4333-8333-333333333333',
      name: 'Cancel workspace',
      pathB64: Buffer.from(workspace, 'utf8').toString('base64url'),
      addedAt: null,
    }],
  })

  const aborted = new AbortController()
  aborted.abort()
  const first = await createFixture({ runner: makeRunner({ workspacePath: workspace }), which: name => name === 'git', store })
  await assert.rejects(call(first.module, 'GET', '/code-review/workspaces', undefined, { signal: aborted.signal }),
    { code: 'LH_CANCELLED' })

  const runner = {
    async run(command, args) {
      const rest = args.slice(args.indexOf('-C') + 2)
      if (rest[0] === 'rev-parse' && rest[1] === '--abbrev-ref') return 'feature/x\n'
      if (rest.includes('status')) throw Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' })
      throw Object.assign(new Error('unexpected'), { code: 1, stdout: '', stderr: '' })
    },
  }
  const cancelStore = memoryStore()
  cancelStore.data.set('code-review:workspaces.json', {
    version: 1,
    workspaces: [{
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Cancel workspace',
      pathB64: Buffer.from(workspace, 'utf8').toString('base64url'),
      addedAt: null,
    }],
  })
  const second = await createFixture({ runner, which: name => name === 'git', store: cancelStore })
  await assert.rejects(call(second.module, 'GET', '/code-review/workspaces'), { code: 'LH_CANCELLED' })
})

test('workspace history drops invalid UTF-8, duplicate ids and rows beyond the workspace cap', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const encode = value => Buffer.from(value, 'utf8').toString('base64url')
  const makeId = index => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  const rows = [
    { id: makeId(1), pathB64: '__4', addedAt: null },
    { id: makeId(2), name: 'Keep first', pathB64: encode(workspace), addedAt: '2026-12-19T08:00:00.000Z' },
    { id: makeId(2), name: 'Duplicate id', pathB64: encode(workspace), addedAt: '2026-12-19T08:00:00.000Z' },
  ]
  for (let index = 3; index <= 67; index++) {
    rows.push({ id: makeId(index), name: `Row ${index}`, pathB64: encode(workspace), addedAt: null })
  }
  const store = memoryStore()
  store.data.set('code-review:workspaces.json', { version: 1, workspaces: rows })
  const { module } = await createFixture({ runner: makeRunner({ workspacePath: workspace }), which: name => name === 'git', store })
  const listed = await call(module, 'GET', '/code-review/workspaces')
  assert.equal(listed.workspaces.length, 64)
  assert.equal(listed.workspaces[0].id, makeId(2))
  assert.equal(listed.workspaces[0].name, 'Keep first')
  assert.equal(listed.workspaces.at(-1).id, makeId(65))
  assert.equal(new Set(listed.workspaces.map(row => row.id)).size, 64)
  assert.equal(listed.workspaces.some(row => row.id === makeId(1) || row.id === makeId(66) || row.id === makeId(67)), false)
})
