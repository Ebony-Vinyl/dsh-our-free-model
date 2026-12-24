import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { call, createFixture, tempWorkspace } from './helpers.mjs'
import {
  DISCUSSION_ID, HOST, MR_IID, MR_URL, OTHER_DISCUSSION_ID, REPO,
  createGlabRunner, makeState,
} from './gitlab-fake.mjs'
import { createGitLab, encodeRepoToken, normalizeHost, parseMrUrl } from '../gitlab.mjs'
import { signals } from '../signals.mjs'
import { canonicalHost, isLoopbackHost } from '../util.mjs'

test('validates merge request URLs and repository tokens', () => {
  assert.deepEqual(parseMrUrl(MR_URL, HOST), { repo: REPO, iid: MR_IID, url: MR_URL })
  assert.throws(() => parseMrUrl(`${MR_URL}?x=1`, HOST), { reason: 'INVALID_MERGE_REQUEST_URL' })
  assert.throws(() => parseMrUrl(`https://evil.example/${REPO}/-/merge_requests/5`, HOST), { reason: 'INVALID_MERGE_REQUEST_URL' })
  assert.throws(() => normalizeHost('localhost'), { reason: 'INVALID_GITLAB_HOST' })
  assert.throws(() => parseMrUrl('https://localhost/group/app/-/merge_requests/1', HOST), { reason: 'INVALID_MERGE_REQUEST_URL' })
  const token = encodeRepoToken(REPO)
  assert.match(token, /^[A-Za-z0-9_-]+$/)
  assert.equal(token.includes('/'), false)
})

test('normalizes configured hosts and rejects loopback aliases', () => {
  assert.equal(normalizeHost('HTTPS://GitLab.Example./'), 'gitlab.example')
  assert.equal(canonicalHost('GitLab.Example.:8443'), 'gitlab.example:8443')
  for (const host of [
    'localhost', 'localhost.', 'LOCALHOST.', 'foo.localhost', 'foo.localhost.',
    '127.0.0.1', '127.1', '127.0.1', '127.0.0.1.', '2130706433', '0x7f000001', '0177.0.0.1',
    '::1', '[::1]', '::ffff:127.0.0.1', '::ffff:7f00:1',
  ]) {
    assert.equal(isLoopbackHost(host), true, `${host} must be recognized as loopback`)
  }
  for (const host of ['gitlab.example', 'gitlab.example:8443', '127.example', '198.51.100.1']) {
    assert.equal(isLoopbackHost(host), false, `${host} must remain reachable`)
  }
  for (const host of ['localhost.', '127.1', '2130706433', '0x7f000001']) {
    assert.throws(() => normalizeHost(host), { reason: 'INVALID_GITLAB_HOST' })
  }
  assert.throws(() => parseMrUrl('https://localhost./group/app/-/merge_requests/1', 'localhost'),
    { reason: 'INVALID_MERGE_REQUEST_URL' })
  assert.deepEqual(parseMrUrl('https://gitlab.example./group/app/-/merge_requests/5', 'gitlab.example'), {
    repo: 'group/app', iid: 5, url: 'https://gitlab.example/group/app/-/merge_requests/5',
  })
})

test('lists authored and current-branch merge requests for the configured host', async t => {
  const workspace = await tempWorkspace()
  t.after(() => fs.rm(workspace, { recursive: true, force: true }))
  const state = makeState()
  const glab = createGlabRunner(state)
  const runner = {
    async run(command, args, options) {
      if (command !== 'git') return glab.run(command, args, options)
      const rest = args.slice(args.indexOf('-C') + 2)
      if (rest[0] === 'rev-parse' && rest[1] === '--show-toplevel') return `${workspace}\n`
      if (rest[0] === 'rev-parse' && rest[1] === '--abbrev-ref') return 'feature/race\n'
      if (rest.includes('status')) return ''
      if (rest.includes('remote')) return `git@${HOST}:${REPO}.git\n`
      if (rest[0] === 'rev-parse' && rest.includes('--verify')) {
        if (rest.some(arg => arg.startsWith('main'))) return `${'a'.repeat(40)}\n`
        throw Object.assign(new Error('no ref'), { code: 128, stdout: '', stderr: 'fatal: needed a single revision' })
      }
      throw Object.assign(new Error('unexpected'), { code: 1, stdout: '', stderr: 'unexpected' })
    },
  }
  const { module } = await createFixture({ runner, gitlabHost: HOST, which: () => true })
  const list = await call(module, 'GET', '/code-review/gitlab/inbox')
  assert.equal(list.hostConfigured, true)
  assert.equal(list.mrs.length, 1)
  assert.equal(list.mrs[0].repo, REPO)
  assert.equal(list.mrs[0].iid, MR_IID)
  assert.equal(list.mrs[0].mine, true)
  assert.equal(list.mrs[0].url, MR_URL)

  const { workspace: ws } = await call(module, 'POST', '/code-review/workspaces', { path: workspace })
  const scoped = await call(module, 'GET', '/code-review/gitlab/inbox', null, { query: { workspaceId: ws.id } })
  assert.equal(scoped.mrs.length, 1)
  assert.ok(state.calls.some(entry => entry.path.includes(`projects/${encodeURIComponent(REPO)}/merge_requests?`) && entry.path.includes('source_branch=feature%2Frace')))
})

test('reports hostConfigured false when glab is missing and no host was given', async () => {
  const state = makeState()
  const glab = createGlabRunner(state)
  const { module } = await createFixture({
    runner: { run: (command, args, options) => glab.run(command, args, options) },
    which: name => name !== 'glab',
  })
  const inbox = await call(module, 'GET', '/code-review/gitlab/inbox')
  assert.deepEqual(inbox, { mrs: [], hostConfigured: false })
})

test('reports a shim-only glab explicitly while keeping the inbox graceful', async () => {
  const state = makeState()
  const glab = createGlabRunner(state)
  const { module } = await createFixture({
    runner: { run: (command, args, options) => glab.run(command, args, options) },
    which: name => name !== 'glab', bins: { glab: 'glab.cmd' }, platform: 'win32',
  })
  const inbox = await call(module, 'GET', '/code-review/gitlab/inbox')
  assert.deepEqual(inbox, { mrs: [], hostConfigured: false })
  await assert.rejects(call(module, 'GET', '/code-review/gitlab/mr', null, {
    query: { repo: REPO, iid: String(MR_IID) },
  }), error => error.code === 'LH_NOT_READY' && error.details?.reason === 'CLI_SHIM_UNSUPPORTED')
})

test('propagates glab cancellation and permission failures instead of masking them', async () => {
  const cancellation = await createFixture({
    runner: { run: async () => { throw Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }) } },
    gitlabHost: HOST, which: () => true,
  })
  await assert.rejects(call(cancellation.module, 'GET', '/code-review/gitlab/mr', null, {
    query: { repo: REPO, iid: String(MR_IID) },
  }), { code: 'LH_CANCELLED' })

  const denied = await createFixture({
    runner: { run: async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) } },
    gitlabHost: HOST, which: () => true,
  })
  await assert.rejects(call(denied.module, 'GET', '/code-review/gitlab/mr', null, {
    query: { repo: REPO, iid: String(MR_IID) },
  }), error => error.code === 'LH_NOT_READY' && error.details?.reason === 'CLI_NOT_EXECUTABLE')
})

test('host discovery propagates cancellation and timeout instead of reporting unconfigured', async () => {
  const cancelled = await createFixture({
    runner: { run: async () => { throw Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' }) } },
    which: () => true,
  })
  await assert.rejects(call(cancelled.module, 'GET', '/code-review/gitlab/inbox'), { code: 'LH_CANCELLED' })

  const timedOut = await createFixture({
    runner: { run: async () => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT', killed: true }) } },
    which: () => true,
  })
  await assert.rejects(call(timedOut.module, 'GET', '/code-review/gitlab/inbox'),
    error => error.code === 'LH_OPERATION_FAILED' && error.status === 504 && error.details?.reason === 'CLI_TIMEOUT')

  const configured = createGitLab({
    exec: { available: () => false, run: async () => { throw new Error('glab must not run') } },
    options: { gitlabHost: HOST },
    env: {},
  })
  assert.equal(await configured.host(), HOST)
})

test('reads CodeRabbit findings, summary, activity and diffs from a merge request', async () => {
  const state = makeState()
  const glab = createGlabRunner(state)
  const { module } = await createFixture({
    runner: { run: (command, args, options) => glab.run(command, args, options) },
    gitlabHost: HOST, which: () => true,
  })
  const token = encodeRepoToken(REPO)
  const { review } = await call(module, 'GET', `/code-review/gitlab/mrs/${token}/${MR_IID}`)
  assert.equal(review.scope, 'gitlab')
  assert.equal(review.engine, 'coderabbit')
  assert.equal(review.findings.length, 1)
  const finding = review.findings[0]
  assert.equal(finding.id, DISCUSSION_ID)
  assert.equal(finding.file, 'src/db.js')
  assert.equal(finding.line, 42)
  assert.equal(finding.severity, 'Critical')
  assert.equal(finding.title, 'SQL injection')
  assert.match(finding.body, /User input reaches the query/)
  assert.match(finding.url, /#note_9001$/)
  assert.ok(finding.replies.some(reply => reply.includes('Thanks for flagging')))
  assert.match(review.summary, /Looks solid overall/)
  assert.equal(review.mr.repo, REPO)
  assert.equal(review.mr.url, MR_URL)
  assert.ok(review.activity.length >= 3)
  assert.equal(review.activity[0].kind, 'Commits')
  assert.ok(review.gitlabStats.checks.includes('Error · CI failed'))
  assert.equal(review.truncated, false)

  const fix = await call(module, 'POST', '/code-review/gitlab/fix-prompt', {
    repo: REPO, iid: MR_IID, findingIds: [DISCUSSION_ID], includeNits: true, mode: 'copy',
  })
  assert.match(fix.prompt, /SQL injection/)
  assert.deepEqual(fix.findingIds, [DISCUSSION_ID])

  const diffs = await call(module, 'GET', `/code-review/gitlab/mrs/${token}/${MR_IID}/diffs`)
  assert.equal(diffs.rows.length, 1)
  assert.equal(diffs.rows[0].file, 'src/db.js')
  assert.equal(diffs.rows[0].status, 'M')
  assert.match(diffs.rows[0].diff, /\+new/)
})

test('parses availability notices and pause commands from GitLab notes', () => {
  const notes = [
    { id: 10, body: '## Review limit reached\nWait 5 minutes for your next included review. Allowance at 2 reviews per hour', author: { username: 'coderabbitai' }, created_at: '2026-12-19T07:00:00Z' },
    { id: 11, body: '@coderabbitai pause', author: { id: 7, username: 'me' } },
    { id: 12, body: '@coderabbitai resume', author: { id: 7, username: 'me' } },
  ]
  const result = signals(notes)
  assert.equal(result.lastCommand, 'resume')
  assert.equal(result.limit.remaining, 0)
  assert.equal(result.limit.rate, 2)
  assert.equal(result.limit.retryAt, Date.parse('2026-12-19T07:05:00Z'))
})

test('truncates over 120 CodeRabbit findings without hiding truncation', async () => {
  const state = makeState()
  const base = state.discussions[0]
  state.discussions = Array.from({ length: 121 }, (_, index) => ({
    id: `${String(index).padStart(40, '0')}`,
    notes: [{ ...base.notes[0], id: 5000 + index, body: `**Minor** | **Minor**\n\n**Finding ${index}**\n\nBody` }],
  }))
  const glab = createGlabRunner(state)
  const { module } = await createFixture({
    runner: { run: (command, args, options) => glab.run(command, args, options) },
    gitlabHost: HOST, which: () => true,
  })
  const token = encodeRepoToken(REPO)
  const { review } = await call(module, 'GET', `/code-review/gitlab/mrs/${token}/${MR_IID}`)
  assert.equal(review.findings.length, 120)
  assert.equal(review.omittedFindings, 1)
  assert.equal(review.truncated, true)
})

test('replies to, resolves and reopens CodeRabbit discussions only', async () => {
  const state = makeState()
  const glab = createGlabRunner(state)
  const { module } = await createFixture({
    runner: { run: (command, args, options) => glab.run(command, args, options) },
    gitlabHost: HOST, which: () => true,
  })
  const token = encodeRepoToken(REPO)
  const base = `/code-review/gitlab/mrs/${token}/${MR_IID}/thread`
  assert.deepEqual(await call(module, 'POST', base, { discussionId: DISCUSSION_ID, action: 'reply', body: 'Will fix' }), { ok: true })
  let callRow = state.calls.at(-1)
  assert.equal(callRow.method, 'POST')
  assert.match(callRow.path, new RegExp(`/discussions/${DISCUSSION_ID}/notes$`))
  assert.deepEqual(callRow.body, { body: 'Will fix' })

  assert.deepEqual(await call(module, 'POST', base, { discussionId: DISCUSSION_ID, action: 'resolve' }), { ok: true })
  callRow = state.calls.at(-1)
  assert.equal(callRow.method, 'PUT')
  assert.deepEqual(callRow.body, { resolved: true })

  assert.deepEqual(await call(module, 'POST', base, { discussionId: DISCUSSION_ID, action: 'reopen' }), { ok: true })
  callRow = state.calls.at(-1)
  assert.deepEqual(callRow.body, { resolved: false })

  await assert.rejects(call(module, 'POST', base, { discussionId: OTHER_DISCUSSION_ID, action: 'resolve' }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(call(module, 'POST', base, { discussionId: DISCUSSION_ID, action: 'reply', body: '' }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(call(module, 'POST', base, { discussionId: '../escape', action: 'resolve' }), { code: 'LH_INVALID_INPUT' })
})

test('bounds large merge-request diff payloads under the Local Hub response ceiling', async () => {
  const state = makeState()
  state.diffRows = Array.from({ length: 12 }, (_, index) => ({
    old_path: `src/file-${index}.js`, new_path: `src/file-${index}.js`, diff: `+${'x'.repeat(60_000)}`,
    new_file: false, deleted_file: false, renamed_file: false,
  }))
  const glab = createGlabRunner(state)
  const { module } = await createFixture({
    runner: { run: (command, args, options) => glab.run(command, args, options) },
    gitlabHost: HOST, which: () => true,
  })
  const diffs = await call(module, 'GET', `/code-review/gitlab/mrs/${encodeRepoToken(REPO)}/${MR_IID}/diffs`, null, { maxBytes: 256 * 1024 })
  assert.ok(diffs.rows.length > 0)
  assert.equal(diffs.more, true)
  assert.ok(diffs.rows.some(row => row.limited === true))
})

test('supports query/body alias routes and leaves reply text untouched', async () => {
  const state = makeState()
  const glab = createGlabRunner(state)
  const { module } = await createFixture({
    runner: { run: (command, args, options) => glab.run(command, args, options) },
    gitlabHost: HOST, which: () => true,
  })
  const { review } = await call(module, 'GET', '/code-review/gitlab/mr', null, {
    query: { repo: REPO, iid: String(MR_IID) },
  })
  assert.equal(review.mr.repo, REPO)
  const reply = 'Please keep the Windows path C:\\work\\repo in mind.'
  assert.deepEqual(await call(module, 'POST', '/code-review/gitlab/thread', {
    repo: REPO, iid: MR_IID, discussionId: DISCUSSION_ID, action: 'reply', body: reply,
  }), { ok: true })
  const posted = state.calls.filter(entry => entry.method === 'POST' && entry.path.endsWith('/notes')).at(-1)
  assert.deepEqual(posted.body, { body: reply })
})
