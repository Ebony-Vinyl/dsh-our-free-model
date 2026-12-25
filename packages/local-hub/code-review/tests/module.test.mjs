import test from 'node:test'
import assert from 'node:assert/strict'
import { createRegistry } from '../../registry.mjs'
import { createCodeReviewModule } from '../index.mjs'
import { fakeJobs, memoryStore } from './helpers.mjs'

test('satisfies the Local Hub registry contract and closes cleanly', async () => {
  const ctx = {
    dataDir: 'unused-by-this-contract-test',
    store: memoryStore(),
    jobs: fakeJobs(),
    clock: () => Date.parse('2026-12-19T08:00:00Z'),
    signal: new AbortController().signal,
    providers: {},
    logger: { warn() {}, info() {} },
  }
  const registry = await createRegistry(ctx, {
    factories: [moduleCtx => createCodeReviewModule(moduleCtx, {
      runner: { async run() { throw Object.assign(new Error('offline'), { code: 'ENOENT' }) } },
      which: () => false,
    })],
  })
  assert.deepEqual(registry.moduleIds(), ['code-review'])
  assert.deepEqual(registry.capabilities().map(row => row.id).sort(), [
    'code-review.fix', 'code-review.gitlab', 'code-review.local',
  ])
  const routes = registry.routes().map(route => `${route.method} ${route.path}`)
  assert.ok(routes.includes('POST /code-review/workspaces'))
  assert.ok(routes.includes('POST /code-review/workspaces/:id/local'))
  assert.ok(routes.includes('POST /code-review/commands/tick'))
  assert.ok(routes.includes('POST /code-review/gitlab/mrs/:repoToken/:iid/thread'))
  const snapshot = await registry.module('code-review').snapshot()
  assert.equal(snapshot.state, 'ready')
  await registry.close()
})
