import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { call, createFixture, tempWorkspace } from './helpers.mjs'

function gitResult(args) {
  return args
}

function makeRunner(state) {
  const calls = []
  async function run(command, args, options) {
    calls.push({ command, args: [...args], input: options?.input })
    if (command === 'git') {
      const directoryIndex = args.indexOf('-C')
      const rest = directoryIndex >= 0 ? args.slice(directoryIndex + 2) : args
      if (rest[0] === 'rev-parse' && rest[1] === '--show-toplevel') {
        if (state.notGit) throw Object.assign(new Error('not a git repository'), { code: 128, stdout: '', stderr: 'fatal: not a git repository' })
        return `${state.workspacePath}\n`
      }
      if (rest[0] === 'rev-parse' && rest[1] === '--abbrev-ref') return `${state.branch ?? 'feature/x'}\n`
      if (rest.includes('status') && rest.includes('--porcelain=v1')) return state.status ?? ' M src/a.js\n?? src/b.js\n'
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

  const status = await call(module, 'GET', `/code-review/workspaces/${added.workspace.id}/status`)
  assert.equal(status.branch, 'feature/x')
  assert.equal(status.dirty, true)
  assert.deepEqual(status.changes, [{ file: 'src/a.js', status: 'M' }, { file: 'src/b.js', status: '?' }])
  assert.ok(status.baseCandidates.includes('main'))
  assert.equal(status.coderabbit.installed, true)
  assert.equal('path' in status, false)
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
