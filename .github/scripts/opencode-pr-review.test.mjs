import assert from 'node:assert/strict';
import test from 'node:test';
import { extractReview, publishReview } from './opencode-pr-review.mjs';
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { splitDiff, prepareChunks, reviewSource, reviewChunks, buildReport } from './opencode-pr-review-runner.mjs';

const marker = '<!-- opencode-pr-review -->';
const context = {
  repo: { owner: 'owner', repo: 'repo' },
  serverUrl: 'https://github.com',
  runId: 42,
  payload: { pull_request: { number: 7, head: { sha: 'abcdef123456' } } },
};

function fakeGithub(comments = [], current = { state: 'open', head: { sha: 'abcdef123456' } }) {
  const writes = [];
  const write = async (kind, input) => {
    writes.push({ kind, ...input });
    if (kind === 'create') {
      comments.push({ id: 100 + comments.length, user: { login: 'github-actions[bot]' }, body: input.body });
    } else {
      comments.find((comment) => comment.id === input.comment_id).body = input.body;
    }
    return { data: { html_url: 'https://github.com/owner/repo/pull/7#issuecomment-1' } };
  };
  const github = {
    rest: {
      pulls: { get: async () => ({ data: current }) },
      issues: {
        listComments() {},
        createComment: (input) => write('create', input),
        updateComment: (input) => write('update', input),
      },
    },
    paginate: async (_method, input) => {
      assert.equal(input.issue_number, 7);
      assert.equal(input.per_page, 100);
      return comments;
    },
  };
  return { github, writes };
}

test('extracts the final answer, joins deltas, and excludes tools and reasoning', () => {
  const raw = [
    { type: 'text', part: { messageID: 'first', text: 'I will inspect the diff' } },
    { type: 'tool_use', part: { text: 'tool output' } },
    { type: 'reasoning', part: { text: 'private reasoning' } },
    { type: 'text', part: { messageID: 'final', text: '发现' } },
    { type: 'text', part: { messageID: 'final', text: '问题。' } },
  ].map(JSON.stringify).join('\r\n') + '\n';
  assert.equal(extractReview(raw), '发现问题。');
});

test('rejects empty, malformed, and failed model reports', () => {
  assert.throws(() => extractReview(''), /no review text/);
  assert.throws(() => extractReview('not JSON'));
  assert.throws(() => extractReview('{"type":"error"}'), /returned an error/);
});

test('creates a review comment and does not overwrite a user spoofing the marker', async () => {
  const { github, writes } = fakeGithub([{ id: 1, user: { login: 'someone' }, body: marker }]);
  const url = await publishReview(github, context, '未发现明确问题。 @someone');
  assert.ok(url.includes('issuecomment'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'create');
  assert.equal(writes[0].issue_number, 7);
  assert.ok(writes[0].body.startsWith(marker));
  assert.ok(writes[0].body.includes('abcdef1'));
  assert.ok(writes[0].body.includes('未执行 PR 代码或测试'));
  assert.ok(!writes[0].body.includes('@someone'));
});

test('updates the existing workflow comment instead of adding a duplicate', async () => {
  const { github, writes } = fakeGithub([
    { id: 1, user: { login: 'github-actions[bot]' }, body: 'unrelated comment' },
    { id: 2, user: { login: 'github-actions[bot]' }, body: marker + '\nold review' },
  ]);
  await publishReview(github, context, '更新后的审查');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].kind, 'update');
  assert.equal(writes[0].comment_id, 2);
});

test('does not publish stale results or comment on a closed PR', async () => {
  for (const current of [
    { state: 'open', head: { sha: 'new-sha' } },
    { state: 'closed', head: { sha: 'abcdef123456' } },
  ]) {
    const { github, writes } = fakeGithub([], current);
    assert.equal(await publishReview(github, context, '旧结果'), null);
    assert.equal(writes.length, 0);
  }
});

test('repeated PR pushes keep one comment containing only the latest review', async () => {
  const comments = [];
  const current = { state: 'open', head: { sha: '' } };
  const { github, writes } = fakeGithub(comments, current);
  for (const sha of ['first-sha', 'second-sha', 'latest-sha']) {
    current.head.sha = sha;
    const event = { ...context, payload: { pull_request: { number: 7, head: { sha } } } };
    await publishReview(github, event, 'review for ' + sha);
  }
  assert.deepEqual(writes.map((write) => write.kind), ['create', 'update', 'update']);
  assert.equal(comments.length, 1);
  assert.ok(comments[0].body.includes('review for latest-sha'));
  assert.ok(!comments[0].body.includes('review for first-sha'));
  assert.ok(!comments[0].body.includes('review for second-sha'));
});

test('keeps oversized reports within the GitHub comment limit', async () => {
  const { github, writes } = fakeGithub();
  await publishReview(github, context, '长'.repeat(70000));
  assert.ok(writes[0].body.length < 65536);
  assert.ok(writes[0].body.includes('完整结果请查看工作流 Summary'));
});

function workspace(t) {
  const parent = join(tmpdir(), 'opencode');
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, 'pr-review-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'input');
  const output = join(dir, 'output');
  mkdirSync(input);
  mkdirSync(output);
  return { dir, input, output };
}

function batches(input, count) {
  mkdirSync(join(input, 'chunks'));
  writeFileSync(join(input, 'pr.md'), 'PR metadata');
  const chunks = Array.from({ length: count }, (_, index) => {
    const file = `chunks/${index + 1}.diff`;
    writeFileSync(join(input, file), '+' + index);
    return { file, bytes: 2 };
  });
  writeFileSync(join(input, 'manifest.json'), JSON.stringify({ totalBytes: count * 2, chunks }));
}

function modelOutput(file, text) {
  writeFileSync(file, JSON.stringify({ type: 'text', sessionID: 'ses_mock', part: { messageID: 'answer', text } }) + '\n');
}

test('streams a diff over 10 MB without losing UTF-8 text or a huge line', async (t) => {
  const { dir } = workspace(t);
  const text = 'diff --git a/large b/large\n@@ -1 +1 @@\n+' + 'x'.repeat(11 * 1024 * 1024) + '中文😀尾部\r\n';
  const file = join(dir, 'large.diff');
  writeFileSync(file, text);
  const pieces = [];
  for await (const piece of splitDiff(createReadStream(file, { encoding: 'utf8', highWaterMark: 65536 }))) {
    assert.ok(Buffer.byteLength(piece) <= 48000);
    assert.ok(!piece.includes('\ufffd'));
    pieces.push(piece);
  }
  assert.ok(pieces.length > 200);
  assert.equal(pieces.join(''), text);
});

test('keeps Unicode code points intact at very small chunk boundaries', async (t) => {
  const { dir } = workspace(t);
  const file = join(dir, 'unicode.diff');
  const text = '+中文😀'.repeat(100) + '\r\n';
  writeFileSync(file, text);
  const pieces = [];
  for await (const piece of splitDiff(createReadStream(file, { encoding: 'utf8', highWaterMark: 7 }), 13)) {
    assert.ok(Buffer.byteLength(piece) <= 13);
    assert.ok(!piece.includes('\ufffd'));
    pieces.push(piece);
  }
  assert.equal(pieces.join(''), text);
});

test('prepares every byte above the former size limit and carries hunk context', async (t) => {
  const { dir, input } = workspace(t);
  const text = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n+' + '中文😀'.repeat(20000) + '\n';
  const diff = join(dir, 'input.diff');
  writeFileSync(diff, text);
  const manifest = await prepareChunks(diff, input, { number: 7 });
  assert.ok(manifest.totalBytes > 120000);
  assert.equal(manifest.totalBytes, Buffer.byteLength(text));
  assert.equal(manifest.chunks.reduce((sum, chunk) => sum + chunk.bytes, 0), Buffer.byteLength(text));
  const marker = '--- 本批原始差异开始 ---\n';
  const raw = manifest.chunks.map((chunk) => {
    const file = readFileSync(join(input, chunk.file), 'utf8');
    return file.slice(file.indexOf(marker) + marker.length);
  }).join('');
  assert.equal(raw, text);
  const continuation = readFileSync(join(input, manifest.chunks[1].file), 'utf8');
  assert.ok(continuation.includes('diff --git a/src/a.js b/src/a.js'));
  assert.ok(continuation.includes('@@ -1 +1 @@'));
  assert.ok(continuation.includes('超长行的中间继续'));
});

test('does not omit files when a PR has more than 3000 changed files', async (t) => {
  const { dir, input } = workspace(t);
  const text = Array.from({ length: 3101 }, (_, index) => `diff --git a/${index}.js b/${index}.js\n@@ -0,0 +1 @@\n+${index}\n`).join('');
  const diff = join(dir, 'many-files.diff');
  writeFileSync(diff, text);
  const manifest = await prepareChunks(diff, input, { number: 7 });
  const marker = '--- 本批原始差异开始 ---\n';
  const combined = manifest.chunks.map((chunk) => {
    const value = readFileSync(join(input, chunk.file), 'utf8');
    return value.slice(value.indexOf(marker) + marker.length);
  }).join('');
  assert.equal(combined, text);
  assert.equal([...combined.matchAll(/^diff --git /gm)].length, 3101);
});

test('rejects invalid UTF-8 even when replacement text has the same byte length', async (t) => {
  const { dir, input } = workspace(t);
  const diff = join(dir, 'invalid.diff');
  writeFileSync(diff, Buffer.from([0xf0, 0x90, 0x80]));
  await assert.rejects(prepareChunks(diff, input, { number: 7 }), {
    code: 'ERR_ENCODING_INVALID_ENCODED_DATA',
  });
});

test('validates pinned Git sources instead of accepting arbitrary Git arguments', () => {
  const event = { pull_request: { number: 7, base: { sha: 'a'.repeat(40) }, head: { sha: 'b'.repeat(40) } } };
  assert.equal(reviewSource(event, 'owner/repo', 'https://github.com').remote, 'https://github.com/owner/repo.git');
  assert.throws(() => reviewSource({ pull_request: { ...event.pull_request, head: { sha: '--upload-pack=bad' } } }, 'owner/repo', 'https://github.com'), /SHA/);
  assert.throws(() => reviewSource(event, 'owner/repo', 'http://github.com'), /server URL/);
});

test('reviews every batch, continues the session, and assembles the full report', async (t) => {
  const { input, output } = workspace(t);
  batches(input, 3);
  const calls = [];
  const complete = await reviewChunks(input, output, async (args, file) => {
    calls.push(args);
    modelOutput(file, file.endsWith('overview.jsonl') ? '综合风险分析' : '批次发现：' + calls.length);
  });
  assert.equal(complete, true);
  assert.equal(calls.length, 4);
  assert.ok(!calls[0].includes('--session'));
  assert.equal(calls[1][calls[1].indexOf('--session') + 1], 'ses_mock');
  const status = buildReport(input, output);
  assert.deepEqual(status, { complete: true, succeeded: 3, failed: 0, pending: 0, count: 3 });
  const report = readFileSync(join(output, 'report.md'), 'utf8');
  for (const text of ['综合风险分析', '批次发现：1', '批次发现：2', '批次发现：3']) assert.ok(report.includes(text));
});

test('continues after a batch failure and explicitly reports incomplete coverage', async (t) => {
  const { input, output } = workspace(t);
  batches(input, 3);
  let call = 0;
  const complete = await reviewChunks(input, output, async (_args, file) => {
    call++;
    if (call === 2) throw new Error('simulated API failure');
    modelOutput(file, '返回分析 ' + call);
  });
  assert.equal(complete, false);
  assert.equal(call, 4);
  assert.deepEqual(buildReport(input, output), { complete: false, succeeded: 2, failed: 1, pending: 0, count: 3 });
  const report = readFileSync(join(output, 'report.md'), 'utf8');
  assert.ok(report.includes('审查未完成'));
  assert.ok(report.includes('返回分析 3'));
  assert.ok(report.includes('simulated API failure'));
});

test('retains completed analysis and marks unfinished batches after interruption', (t) => {
  const { input, output } = workspace(t);
  batches(input, 2);
  writeFileSync(join(output, 'batch-1.json'), JSON.stringify({ ok: true, text: '已完成的分析' }));
  assert.deepEqual(buildReport(input, output), { complete: false, succeeded: 1, failed: 0, pending: 1, count: 2 });
  assert.ok(readFileSync(join(output, 'report.md'), 'utf8').includes('已完成的分析'));
});

test('keeps all detailed findings when the final model summary fails', async (t) => {
  const { input, output } = workspace(t);
  batches(input, 1);
  await reviewChunks(input, output, async (_args, file) => {
    if (file.endsWith('overview.jsonl')) throw new Error('summary failed');
    modelOutput(file, '完整的具体发现');
  });
  assert.equal(buildReport(input, output).complete, true);
  const report = readFileSync(join(output, 'report.md'), 'utf8');
  assert.ok(report.includes('完整的具体发现'));
  assert.ok(report.includes('综合摘要生成失败'));
});

test('keeps a complete report beyond the comment limit and bounds only its summary', (t) => {
  const { input, output } = workspace(t);
  batches(input, 1);
  const finding = '详'.repeat(90000) + '完整报告末尾';
  writeFileSync(join(output, 'batch-1.json'), JSON.stringify({ ok: true, text: finding }));
  writeFileSync(join(output, 'overview.json'), JSON.stringify({ text: '综'.repeat(70000) }));
  buildReport(input, output);
  const report = readFileSync(join(output, 'report.md'), 'utf8');
  assert.ok(report.includes(finding));
  assert.ok(report.length > 150000);
  assert.ok(readFileSync(join(output, 'summary.md'), 'utf8').length < 50000);
});

test('reports preparation failure without pretending a PR passed', (t) => {
  const { input, output } = workspace(t);
  assert.equal(buildReport(input, output).complete, false);
  assert.ok(readFileSync(join(output, 'report.md'), 'utf8').includes('完整差异准备失败'));
});

test('adds a complete report link while still maintaining a single review comment', async () => {
  const comments = [];
  const { github, writes } = fakeGithub(comments);
  await publishReview(github, context, '第一版摘要', 'https://github.com/owner/repo/actions/artifacts/1');
  await publishReview(github, context, '最新摘要', 'https://github.com/owner/repo/actions/artifacts/2');
  assert.equal(comments.length, 1);
  assert.deepEqual(writes.map((write) => write.kind), ['create', 'update']);
  assert.ok(comments[0].body.includes('最新摘要'));
  assert.ok(comments[0].body.includes('[下载完整分析报告](https://github.com/owner/repo/actions/artifacts/2)'));
  assert.ok(!comments[0].body.includes('第一版摘要'));
});

test('still produces a report when interrupted JSON files are incomplete', (t) => {
  const { input, output } = workspace(t);
  batches(input, 1);
  writeFileSync(join(output, 'batch-1.json'), JSON.stringify({ ok: true, text: '已保存的完整分析' }));
  writeFileSync(join(output, 'overview.json'), '{');
  assert.equal(buildReport(input, output).complete, true);
  assert.ok(readFileSync(join(output, 'report.md'), 'utf8').includes('已保存的完整分析'));
  writeFileSync(join(input, 'manifest.json'), '{');
  assert.equal(buildReport(input, output).complete, false);
  assert.ok(readFileSync(join(output, 'report.md'), 'utf8').includes('完整差异准备失败'));
});
