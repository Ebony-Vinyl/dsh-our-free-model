import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import {
  applyIgnoreFindings, buildReviewRecord, computeStats, parseCoderabbitStream,
  reviewFromModelText, reviewStore, summarizeReview,
} from '../reviews.mjs'
import { publicJson } from '../../contracts.mjs'
import { memoryStore } from './helpers.mjs'
import { buildFixPrompt } from '../prompts.mjs'
import { cleanFinding, safeText } from '../util.mjs'

test('parses CodeRabbit NDJSON findings and completion status', () => {
  const workspacePath = path.resolve('tmp', 'repo')
  const absolute = path.join(workspacePath, 'src', 'b.js')
  const lines = [
    JSON.stringify({
      type: 'finding', severity: 'critical', fileName: 'src/app.js', startLine: 12,
      category: 'Security', title: 'SQL injection', comment: 'User input reaches query.',
      codegenInstructions: 'Use bound parameters.',
    }),
    JSON.stringify({
      type: 'finding', severity: 'minor', fileName: absolute, startLine: 3,
      title: 'Unused variable', comment: 'Remove the unused binding.',
    }),
    JSON.stringify({ type: 'event', message: 'ignored' }),
    'not-json',
    JSON.stringify({ type: 'complete', status: 'review_completed', message: 'Reviewed 2 files' }),
  ].join('\n')
  const parsed = parseCoderabbitStream(lines, { workspacePath })
  assert.equal(parsed.status, 'complete')
  assert.equal(parsed.summary, 'Reviewed 2 files')
  assert.equal(parsed.findings.length, 2)
  assert.equal(parsed.findings[0].severity, 'Critical')
  assert.equal(parsed.findings[0].file, 'src/app.js')
  assert.equal(parsed.findings[0].line, 12)
  assert.match(parsed.findings[0].body, /Use bound parameters/)
  assert.equal(parsed.findings[1].file, 'src/b.js')
  assert.equal(parsed.findings[1].severity, 'Minor')
  assert.deepEqual(parsed.stats.bySeverity, { critical: 1, major: 0, minor: 1, info: 0, nitpick: 0 })
})

test('marks failed, errored and skipped CodeRabbit runs truthfully', () => {
  const error = parseCoderabbitStream(JSON.stringify({ type: 'error', message: 'Quota unavailable' }), { failed: false })
  assert.equal(error.status, 'incomplete')
  assert.equal(error.summary, 'Quota unavailable')

  const skipped = parseCoderabbitStream([
    JSON.stringify({ type: 'complete', status: 'review_skipped', message: 'No changes' }),
  ].join('\n'))
  assert.equal(skipped.status, 'no_changes')

  const failed = parseCoderabbitStream([
    JSON.stringify({ type: 'finding', severity: 'major', fileName: 'a.js', title: 'X', comment: 'Y' }),
  ].join('\n'), { failed: true })
  assert.equal(failed.status, 'incomplete')
  assert.equal(failed.findings.length, 1)
})

test('keeps scanning the terminal event after the 120-finding cap', () => {
  const lines = []
  for (let index = 0; index < 121; index += 1) {
    lines.push(JSON.stringify({
      type: 'finding', severity: 'minor', fileName: `src/file-${index}.js`, startLine: index + 1,
      title: `Finding ${index}`, comment: 'Details',
    }))
  }
  lines.push(JSON.stringify({ type: 'complete', status: 'review_completed', message: 'All findings delivered' }))
  const parsed = parseCoderabbitStream(lines.join('\n'))
  assert.equal(parsed.status, 'complete')
  assert.equal(parsed.summary, 'All findings delivered')
  assert.equal(parsed.findings.length, 120)
  assert.equal(parsed.omittedFindings, 1)
  assert.equal(parsed.truncated, true)
  const record = buildReviewRecord({
    workspaceName: 'demo', branch: 'main', engine: 'coderabbit', status: parsed.status,
    summary: parsed.summary, findings: parsed.findings, omittedFindings: parsed.omittedFindings,
    truncated: parsed.truncated,
  })
  assert.equal(record.status, 'complete')
  assert.equal(record.omittedFindings, 1)
  assert.equal(record.truncated, true)
})

test('sanitizes local paths and loopback URLs from model review output', () => {
  const text = '```json\n' + JSON.stringify({
    summary: 'Check C:\\Users\\private\\repo and http://localhost:3000/debug',
    findings: [{
      file: 'C:\\Users\\private\\repo\\src\\app.js', line: 5, severity: 'high',
      title: 'Leak', body: 'Do not call http://127.0.0.1:8080/secret or open C:\\secret.txt',
      codegenInstructions: 'Keep secrets local.',
    }],
  }) + '\n```'
  const result = reviewFromModelText(text)
  assert.equal(result.status, 'complete')
  assert.equal(result.findings.length, 1)
  assert.equal(result.findings[0].severity, 'Major')
  assert.equal(result.findings[0].file, 'Users/private/repo/src/app.js')
  assert.doesNotMatch(result.findings[0].body, /127\.0\.0\.1|C:\\/)
  assert.match(result.findings[0].body, /\[local-url\]|\[local-path\]/)
  assert.doesNotThrow(() => publicJson(result))
})

test('redacts POSIX and forward-slash Windows absolute paths without hiding relative paths', () => {
  const input = [
    'win C:/Users/alice/repo/src/app.js',
    'mac /Users/alice/repo/src/app.js',
    'linux /home/alice/work/app.js',
    'generic /work/project/src/app.js',
    'relative src/app.js ./src/app.js ../src/app.js',
    'route /api/v1/users',
    'public https://example.com/Users/alice/repo/src/app.js',
  ].join('\n')
  const cleaned = safeText(input, 4000)
  assert.doesNotMatch(cleaned, /C:\/Users/)
  assert.doesNotMatch(cleaned, /(?:^|\s)\/Users\/alice/)
  assert.doesNotMatch(cleaned, /(?:^|\s)\/home\/alice/)
  assert.doesNotMatch(cleaned, /(?:^|\s)\/work\/project/)
  assert.match(cleaned, /relative src\/app\.js \.\/src\/app\.js \.\.\/src\/app\.js/)
  assert.match(cleaned, /route \/api\/v1\/users/)
  assert.match(cleaned, /https:\/\/example\.com\/Users\/alice\/repo\/src\/app\.js/)
  assert.match(cleaned, /\[local-path\]/)
  assert.doesNotMatch(safeText('C:/Users/Jane Doe/private/repo/src/app.js'), /Doe|private\/repo/)
  assert.doesNotMatch(safeText('/Users/Jane Doe/private/repo/src/app.js'), /Doe|private\/repo/)
  const prose = safeText('Open C:/Users/alice/repo/src/app.js for details')
  assert.equal(prose, 'Open [local-path] for details')
  assert.equal(safeText('C:/Program Files/App/secret.txt then'), '[local-path] then')
  assert.equal(safeText('/Library/Application Support/App/secret.txt then'), '[local-path] then')
  assert.equal(safeText('/Applications/My App/secret.txt'), '[local-path]')
  assert.equal(safeText('/var/folders/ab/cd/T/app.js'), '[local-path]')
  assert.equal(safeText('file:///Users/Jane Doe/private/repo/src/app.js'), '[local-path]')
  assert.equal(safeText('Open C:/Program Files/App/secret.txt.'), 'Open [local-path].')
  assert.equal(safeText('Open /Library/Application Support/App/secret.txt.'), 'Open [local-path].')
  assert.equal(safeText('Open file:///Users/Jane Doe/private/repo/src/app.js.'), 'Open [local-path].')
  assert.equal(safeText('C:/Users/Jane Doe/repo/src/app.js}'), '[local-path]}')
  assert.equal(safeText('C:/Program Files (x86)/App/secret.txt then'), '[local-path] then')
  assert.equal(safeText('Open /Users/Jane Doe/private/repo for details'), 'Open [local-path] for details')
  assert.equal(safeText('Open D:/My Projects/secret/repo then'), 'Open [local-path] then')
  assert.equal(safeText('Open file:///Users/Jane Doe/private/repo then'), 'Open [local-path] then')
  assert.equal(safeText('C:/My File.txt then'), '[local-path] then')
  assert.equal(safeText('route /api/v1/users and src/app.js'), 'route /api/v1/users and src/app.js')
  assert.equal(safeText('GET /api/v1/users details.txt'), 'GET /api/v1/users details.txt')
  assert.equal(safeText('POST /api/chat returns error.json'), 'POST /api/chat returns error.json')
  assert.equal(safeText('Open C:/foo and src/app.js for details'), 'Open [local-path] and src/app.js for details')
  assert.equal(safeText('Open C:/foo, then see src/bar for details'), 'Open [local-path], then see src/bar for details')
  assert.equal(safeText('Open file:///foo and src/app.js for details'), 'Open [local-path] and src/app.js for details')
  assert.equal(safeText('Open D:/Clients/Acme Corp then'), 'Open [local-path] then')
  assert.equal(safeText('Open /Applications/My App (Beta) then'), 'Open [local-path] then')
  assert.equal(safeText('Open file:///Users/Jane Doe/Clients/Acme Corp then'), 'Open [local-path] then')
  assert.equal(safeText('Open C:/Program Files/App/secret (1).txt then'), 'Open [local-path] then')
  assert.equal(safeText('Open /Users/Jane Doe/private/repo/file (1).txt then'), 'Open [local-path] then')
  assert.equal(safeText('path C:/Program Files/App/secret.txt。end'), 'path [local-path]。end')
  assert.equal(safeText('GET /api/v1/users should match src/app.js'), 'GET /api/v1/users should match src/app.js')
  assert.equal(safeText('GET /api/v1/users matches src/app.js'), 'GET /api/v1/users matches src/app.js')
  assert.equal(safeText('POST /api/chat uses error.json'), 'POST /api/chat uses error.json')
  assert.equal(safeText('Open C:/foo check src/app.js for details'), 'Open [local-path] check src/app.js for details')
  assert.equal(safeText('Open C:/foo should work with src/app.js'), 'Open [local-path] should work with src/app.js')
  assert.equal(safeText('GET /api/v1/users when src/app.js fails'), 'GET /api/v1/users when src/app.js fails')
  assert.equal(safeText('Open file:///foo check src/app.js for details'), 'Open [local-path] check src/app.js for details')
  assert.equal(safeText('Open /Users/Jane Doe/Research and Development then'), 'Open [local-path] then')
  assert.equal(safeText('Open D:/Clients/Research and Development then'), 'Open [local-path] then')
  assert.equal(safeText('Open /Applications/Notes and Things then'), 'Open [local-path] then')
  assert.equal(safeText('Open file:///Users/Jane Doe/Research and Development then'), 'Open [local-path] then')
  assert.equal(safeText('Open C:/Program Files/App/secret and notes.txt then'), 'Open [local-path] then')
  assert.equal(safeText('C:/Users/alice/repo/src/app.js Missing null check'), '[local-path] Missing null check')
  assert.equal(safeText('Open C:/Users/alice/repo/src/app.js Critical security issue'), 'Open [local-path] Critical security issue')
  assert.equal(safeText('Open file:///Users/alice/repo/src/app.js Ensure input validation'), 'Open [local-path] Ensure input validation')
  assert.equal(safeText('Open C:/foo Note the issue'), 'Open [local-path] Note the issue')
  assert.equal(safeText('Open C:/foo Fix src/app.js'), 'Open [local-path] Fix src/app.js')
  assert.equal(safeText('Open /Users/alice/my repo then'), 'Open [local-path] then')
  assert.equal(safeText('Open C:/Users/alice/my project then'), 'Open [local-path] then')
  assert.equal(safeText('Open D:/Clients/acme corp then'), 'Open [local-path] then')
  assert.equal(safeText('Open /Users/alice/Research and development then'), 'Open [local-path] then')
  assert.equal(safeText('Open file:///Users/alice/my repo then'), 'Open [local-path] then')
  assert.equal(safeText('/workspace/my project/src/app.js'), '[local-path]')
  assert.equal(safeText('/media/alice/My Drive/file.txt'), '[local-path]')
  assert.equal(safeText('/run/user/alice/my app/file.txt'), '[local-path]')
})

test('redacts prefixed, UNC and delimited paths without swallowing surrounding prose', () => {
  const cases = [
    ['path:/Users/alice/repo/src/app.js', 'path:[local-path]'],
    ['file:/Users/alice/repo/src/app.js', 'file:[local-path]'],
    ['Path:/Users/alice/repo', 'Path:[local-path]'],
    ['1:/Users/alice/repo', '1:[local-path]'],
    ['path:C:\\Users\\alice\\repo\\secret.txt', 'path:[local-path]'],
    ['file:C:\\Users\\alice\\repo\\secret.txt', 'file:[local-path]'],
    ['/Users/Jane Doe/Research and Development/src/app.js', '[local-path]'],
    ['/Users/alice/My Check Directory/secret.js', '[local-path]'],
    ['\\\\server\\share\\alice\\secret.txt', '[local-path]'],
    ['//Users/alice/repo', '[local-path]'],
    ['[app.js](/Users/alice/repo/src/app.js)', '[app.js]([local-path])'],
    ['See (C:/Users/alice/repo/app.js)', 'See ([local-path])'],
    ['See <file:///Users/alice/repo/app.js>', 'See <[local-path]>'],
    ['Check `/Users/alice/repo/app.js` now', 'Check `[local-path]` now'],
    ['- /Users/alice/repo: issue', '- [local-path]: issue'],
    ['In /Users/alice/repo, the config is invalid', 'In [local-path], the config is invalid'],
    ['Found /Users/alice/repo The bug is in src/app.js', 'Found [local-path] The bug is in src/app.js'],
    ['The workspace C:\\Users\\alice\\repo, which is large, has a bug', 'The workspace [local-path], which is large, has a bug'],
    ['See "C:\\Users\\alice\\repo\\secret.txt" now', 'See "[local-path]" now'],
    ['[docs](/Users/Jane Doe/Research and Development/) next', '[docs]([local-path]) next'],
    ['file://localhost/Users/alice/repo/src/app.js', '[local-path]'],
    ['file://server/share/alice/secret.txt', '[local-path]'],
    ['// TODO: fix null check', '// TODO: fix null check'],
    ['Found this:\n// handle the error\nreturn value', 'Found this:\n// handle the error\nreturn value'],
    ['Code: // keep this comment', 'Code: // keep this comment'],
    ['a \\\\ b', 'a \\\\ b'],
    ['The /Users/alice/repo build is broken', 'The [local-path] build is broken'],
    ['The /Users/alice/repo tests are failing', 'The [local-path] tests are failing'],
    ['See /Users/alice/repo file for details', 'See [local-path] file for details'],
    ['The /Users/alice/repo tests on CI are failing', 'The [local-path] tests on CI are failing'],
    ['Open /Users/alice/repo file at line 12', 'Open [local-path] file at line 12'],
    ['The /Users/alice/repo code in src/app.js is wrong', 'The [local-path] code in src/app.js is wrong'],
    ['The /Users/alice/repo build on Windows fails', 'The [local-path] build on Windows fails'],
    ['The /Users/alice/MyProject README is outdated', 'The [local-path] README is outdated'],
    ['The /Users/alice/repo (main) is broken', 'The [local-path] (main) is broken'],
    ['The /Users/alice/MyProject Desktop is outdated', 'The [local-path] Desktop is outdated'],
    ['Open /Users/alice/MyApp for details', 'Open [local-path] for details'],
    ['Open /Users/alice/MyApp for more details', 'Open [local-path] for more details'],
    ['The /Users/alice/Repo the build is broken', 'The [local-path] the build is broken'],
    ['/Users/alice/my repo', '[local-path]'],
    ['/Users/alice/my repo.', '[local-path].'],
    ['/Users/alice/my repo)', '[local-path])'],
    ['/Users/alice/my project name/secret.js', '[local-path]'],
    ['[docs](/Users/alice/my repo)', '[docs]([local-path])'],
    ['Open /Users/Jane Doe', 'Open [local-path]'],
    ['Open /Users/Jane Doe.', 'Open [local-path].'],
    ['Open /Users/Jane Doe, please fix', 'Open [local-path], please fix'],
    ['Open /Users/Jane Doe for details', 'Open [local-path] for details'],
    ['C:/Program Files', '[local-path]'],
    ['Open D:/Clients/Acme Corp', 'Open [local-path]'],
    ['Open /Users/alice/public repo', 'Open [local-path]'],
    ['Open C:/Users/alice/Public Documents', 'Open [local-path]'],
    ['错误位于 /Users/Jane Doe。', '错误位于 [local-path]。'],
    ['文件在 /Users/Jane Doe（旧版）中', '文件在 [local-path]（旧版）中'],
    ['打开「/Users/Jane Doe」目录', '打开「[local-path]」目录'],
    ['错误位于（/Users/alice/repo）。', '错误位于（[local-path]）。'],
    ['「/Users/alice/repo」后续', '「[local-path]」后续'],
    ['文件在 /Users/alice/repo（旧版）中', '文件在 [local-path]（旧版）中'],
    ['C:/Users/alice/repo/src/app.js）后续', '[local-path]）后续'],
  ]
  for (const [input, expected] of cases) assert.equal(safeText(input), expected, input)
})

test('cleanFinding keeps direct absolute finding paths inside the privacy boundary', () => {
  const finding = { file: '/Users/alice/repo/src/a.js', title: 't', body: 'b' }
  assert.equal(cleanFinding(finding, { workspacePath: '/Users/alice/repo' }).file, 'src/a.js')
  assert.equal(cleanFinding({ ...finding, file: '/tmp/outside/a.js' }, { workspacePath: '/Users/alice/repo' }).file, 'a.js')
})

test('redacts the exact workspace root even when its directory name contains spaces', () => {
  const workspace = path.join(os.tmpdir(), 'ofm code review', 'repo')
  const slashPath = workspace.replace(/\\/g, '/')
  const result = reviewFromModelText(JSON.stringify({
    summary: `Workspace ${slashPath}`,
    findings: [{
      file: `${slashPath}/src/app.js`, line: 1, severity: 'major',
      title: `Issue in ${slashPath}`, body: `Open ${slashPath} and ${slashPath}/src/app.js`,
    }],
  }), { workspacePath: workspace })
  assert.doesNotMatch(result.summary, /ofm code review/)
  assert.doesNotMatch(result.summary, /private\/repo/)
  assert.equal(result.summary, 'Workspace [local-path]')
  assert.doesNotMatch(result.findings[0].title, /ofm code review/)
  assert.doesNotMatch(result.findings[0].body, /ofm code review/)
  assert.equal(result.findings[0].file, 'src/app.js')
})

test('redacts case-variant Windows workspace roots completely', () => {
  const result = reviewFromModelText(JSON.stringify({
    summary: 'Open d:/tmp/my workspace/repo for details',
    findings: [],
  }), { workspacePath: 'D:/tmp/My Workspace/repo' })
  assert.equal(result.summary, 'Open [local-path] for details')
})

test('redacts case-variant POSIX workspace roots', () => {
  const result = reviewFromModelText(JSON.stringify({
    summary: 'Open /users/alice/my workspace/repo for details',
    findings: [],
  }), { workspacePath: '/Users/Alice/My Workspace/repo' })
  assert.equal(result.summary, 'Open [local-path] for details')
})

test('invalid model output is rejected instead of returning a fake clean review', () => {
  assert.throws(() => reviewFromModelText('{"findings": "nope"}'), { name: 'CodeReviewError', reason: 'INVALID_MODEL_RESPONSE' })
  assert.throws(() => reviewFromModelText('not json'), { name: 'CodeReviewError', reason: 'INVALID_MODEL_RESPONSE' })
})

test('records, ignores and summarizes findings consistently', () => {
  const review = buildReviewRecord({
    workspaceId: '11111111-1111-4111-8111-111111111111', workspaceName: 'demo', branch: 'feature/x',
    engine: 'coderabbit', status: 'complete', summary: 'Summary',
    findings: [
      { file: 'a.js', severity: 'critical', title: 'A', body: 'a', replies: [] },
      { file: 'b.js', severity: 'nitpick', title: 'B', body: 'b', replies: [] },
    ],
  })
  assert.equal(review.stats.total, 2)
  assert.equal(review.stats.open, 2)
  const ignored = applyIgnoreFindings(review, review.findings[0].id, true)
  assert.equal(ignored.findings[0].ignored, true)
  assert.equal(ignored.stats.ignored, 1)
  assert.equal(ignored.stats.open, 1)
  assert.throws(() => applyIgnoreFindings(review, 'missing', true), { reason: 'FINDING_NOT_FOUND' })
  const summary = summarizeReview(review)
  assert.equal(summary.findingCount, 2)
  assert.equal(summary.findings, undefined)
})

test('review store persists, trims per branch and updates findings', async () => {
  const store = memoryStore()
  const reviews = reviewStore(store)
  const workspaceId = '11111111-1111-4111-8111-111111111111'
  for (let index = 0; index < 12; index++) {
    await reviews.add(buildReviewRecord({
      id: `review-${String(index).padStart(4, '0')}-aaaa`, workspaceId, workspaceName: 'demo', branch: 'main',
      summary: `run ${index}`, findings: [{ file: 'a.js', severity: 'minor', title: 'T', body: 'B' }],
      completedAt: Date.UTC(2026, 11, 19, 0, index),
    }))
  }
  const list = await reviews.list({ workspaceId, branch: 'main', limit: 50 })
  assert.equal(list.length, 10)
  assert.equal(list[0].summary, 'run 11')
  const first = await reviews.get(list[0].id)
  const ignored = await reviews.mutate(first.id, review => applyIgnoreFindings(review, review.findings[0].id, true))
  assert.equal(ignored.findings[0].ignored, true)
  // A second store instance reads the same persisted document.
  const reloaded = reviewStore(store)
  assert.equal((await reloaded.get(first.id)).findings[0].ignored, true)
  assert.equal(computeStats(ignored.findings).ignored, 1)
})

test('review store keeps its previous cache when persistence fails', async () => {
  const store = memoryStore()
  const originalWrite = store.write.bind(store)
  let fail = false
  store.write = async (...args) => {
    if (fail) throw new Error('disk full')
    return originalWrite(...args)
  }
  const reviews = reviewStore(store)
  const added = await reviews.add(buildReviewRecord({
    id: 'review-0001-aaaa', workspaceId: null, workspaceName: 'demo', branch: 'main',
    summary: 'stable', findings: [{ file: 'a.js', severity: 'minor', title: 'T', body: 'B' }],
  }))
  fail = true
  await assert.rejects(reviews.mutate(added.id, review => applyIgnoreFindings(review, review.findings[0].id, true)),
    error => error.reason === 'REVIEW_STORE_WRITE_FAILED')
  assert.equal((await reviews.get(added.id)).findings[0].ignored, false)
  assert.equal((await reviews.get(added.id)).summary, 'stable')
})

test('fix prompts stay inside the Local Hub string limit and disclose omissions', () => {
  const review = buildReviewRecord({
    workspaceName: 'demo', branch: 'main', engine: 'ofm', status: 'complete', summary: 'Large review',
    findings: Array.from({ length: 30 }, (_, index) => ({
      file: `src/file-${index}.js`, line: index + 1, severity: 'minor', title: `Issue ${index}`,
      body: `detail ${index} `.repeat(800), replies: [],
    })),
  })
  const result = buildFixPrompt(review)
  assert.ok(result.prompt.length <= 14_000)
  assert.ok(result.findingIds.length >= 1 && result.findingIds.length < 30)
  assert.match(result.prompt, /omitted to fit the prompt budget/)
  assert.doesNotThrow(() => publicJson(result))
})
