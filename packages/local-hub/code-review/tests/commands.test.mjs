import test from 'node:test'
import assert from 'node:assert/strict'
import { call, createFixture } from './helpers.mjs'
import { HOST, MR_IID, MR_URL, REPO, createGlabRunner, makeState } from './gitlab-fake.mjs'

async function fixture() {
  const state = makeState()
  let now = Date.parse('2026-12-19T08:00:00Z')
  const glab = createGlabRunner(state, { clock: () => now })
  const created = await createFixture({
    runner: { run: (command, args, options) => glab.run(command, args, options) },
    gitlabHost: HOST, which: () => true, clock: () => now,
  })
  return { ...created, state, advance(ms) { now += ms } }
}

test('pauses, cancels and resumes reviews without storing tokens', async () => {
  const { module, state, advance, now, store } = await fixture()
  const initial = await call(module, 'GET', '/code-review/commands')
  assert.deepEqual(initial.state, { message: '', timer: null })

  const until = now() + 60_000
  const paused = await call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL, until,
  })
  assert.equal(paused.state.timer.repo, REPO)
  assert.equal(paused.state.timer.until, until)
  assert.match(paused.state.message, /Posted @coderabbitai pause/)
  let post = state.calls.filter(entry => entry.method === 'POST' && entry.path.endsWith('/notes')).at(-1)
  assert.deepEqual(post.body, { body: '@coderabbitai pause' })
  const persisted = JSON.stringify([...store.data.values()])
  assert.doesNotMatch(persisted, /token|password|authorization/i)

  await assert.rejects(call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL, until: until + 60_000,
  }), { code: 'LH_INVALID_INPUT' })

  const cancelled = await call(module, 'POST', '/code-review/commands', {
    action: 'cancel', url: MR_URL, until,
  })
  assert.equal(cancelled.state.timer, null)
  assert.match(cancelled.state.message, /cancelled/i)

  const resumed = await call(module, 'POST', '/code-review/commands', {
    action: 'resume', repo: REPO, iid: MR_IID, url: MR_URL,
  })
  assert.equal(resumed.state.timer, null)
  post = state.calls.filter(entry => entry.method === 'POST' && entry.path.endsWith('/notes')).at(-1)
  assert.deepEqual(post.body, { body: '@coderabbitai resume' })
  advance(1000)

  const duplicate = await call(module, 'POST', '/code-review/commands', {
    action: 'resume', repo: REPO, iid: MR_IID, url: MR_URL,
  }).catch(error => error)
  assert.equal(duplicate.code, 'LH_INVALID_INPUT')
})

test('rejects invalid timers, foreign merge requests and untrusted URLs', async () => {
  const { module, now, state } = await fixture()
  await assert.rejects(call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL, until: now() + 8 * 24 * 3600_000,
  }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(call(module, 'POST', '/code-review/commands', {
    action: 'resume', repo: REPO, iid: MR_IID, url: MR_URL, until: now() + 60_000,
  }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: 'other/repo', iid: MR_IID, url: MR_URL, until: now() + 60_000,
  }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: REPO, iid: MR_IID, url: `https://evil.example/${REPO}/-/merge_requests/5`,
  }), { code: 'LH_INVALID_INPUT' })
  state.mrState = 'closed'
  await assert.rejects(call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL,
  }), { code: 'LH_NOT_FOUND' })
})

test('ticks before a timer is due without posting anything', async () => {
  const { module, state, now, advance } = await fixture()
  const until = now() + 60_000
  await call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL, until,
  })
  const before = state.calls.length
  advance(30_000)
  const ticked = await call(module, 'POST', '/code-review/commands/tick', {})
  assert.equal(ticked.state.timer.until, until)
  assert.equal(state.calls.length, before)
})

test('auto-resumes once when due and verifies the latest pause command', async () => {
  const { module, state, now, advance } = await fixture()
  const until = now() + 60_000
  await call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL, until,
  })
  advance(61_000)
  const ticked = await call(module, 'POST', '/code-review/commands/tick', {})
  assert.equal(ticked.state.timer, null)
  assert.match(ticked.state.message, /Posted @coderabbitai resume/)
  const posts = state.calls.filter(entry => entry.method === 'POST' && entry.path.endsWith('/notes'))
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1].body, { body: '@coderabbitai resume' })
  // A second tick cannot post again because the timer was claimed.
  const after = state.calls.length
  const second = await call(module, 'POST', '/code-review/commands/tick', {})
  assert.equal(second.state.timer, null)
  assert.equal(state.calls.length, after)
})

test('refuses an unverifiable or stale timed resume and never retries automatically', async () => {
  {
    const { module, state, now, advance } = await fixture()
    const until = now() + 60_000
    await call(module, 'POST', '/code-review/commands', {
      action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL, until,
    })
    state.notes.unshift({ id: state.nextNoteId++, body: '@coderabbitai pause', author: { id: state.userId, username: 'me' } })
    advance(61_000)
    const postsBefore = state.calls.filter(entry => entry.method === 'POST' && entry.path.endsWith('/notes')).length
    const ticked = await call(module, 'POST', '/code-review/commands/tick', {})
    assert.equal(ticked.state.timer, null)
    assert.match(ticked.state.message, /could not be confirmed/)
    const postsAfter = state.calls.filter(entry => entry.method === 'POST' && entry.path.endsWith('/notes')).length
    assert.equal(postsAfter, postsBefore)
  }
  {
    const { module, now, advance } = await fixture()
    const until = now() + 60_000
    await call(module, 'POST', '/code-review/commands', {
      action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL, until,
    })
    advance(61_000 + 11 * 60_000)
    const ticked = await call(module, 'POST', '/code-review/commands/tick', {})
    assert.equal(ticked.state.timer, null)
    assert.match(ticked.state.message, /could not be confirmed/)
  }
})

test('does not retry after an ambiguous resume failure', async () => {
  const { module, state, now, advance } = await fixture()
  const until = now() + 60_000
  await call(module, 'POST', '/code-review/commands', {
    action: 'pause', repo: REPO, iid: MR_IID, url: MR_URL, until,
  })
  state.failPost = true
  advance(61_000)
  const ticked = await call(module, 'POST', '/code-review/commands/tick', {})
  assert.equal(ticked.state.timer, null)
  assert.match(ticked.state.message, /could not be confirmed/)
  state.failPost = false
  const attempts = state.calls.length
  await call(module, 'POST', '/code-review/commands/tick', {})
  assert.equal(state.calls.length, attempts)
})
