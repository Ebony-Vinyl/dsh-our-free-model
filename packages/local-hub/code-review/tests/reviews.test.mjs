import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  applyIgnoreFindings, buildReviewRecord, computeStats, parseCoderabbitStream,
  reviewFromModelText, reviewStore, summarizeReview,
} from '../reviews.mjs'
import { publicJson } from '../../contracts.mjs'
import { memoryStore } from './helpers.mjs'
import { buildFixPrompt } from '../prompts.mjs'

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
