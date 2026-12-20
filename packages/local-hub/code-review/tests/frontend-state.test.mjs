import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  COMMAND_POLL_MS, commandPollDelay, createLatestGuard, reviewTargetKey, shouldBootstrapCommandState, shouldClearReply,
} from '../../../standalone/frontend/code-review/client-state.mjs'

const pageSource = fs.readFileSync(
  new URL('../../../standalone/frontend/code-review/index.tsx', import.meta.url),
  'utf8',
)

test('latest guard discards stale responses after a newer request or selection', () => {
  const guard = createLatestGuard()
  const first = guard.begin()
  assert.equal(guard.isCurrent(first), true)
  const second = guard.begin()
  assert.equal(guard.isCurrent(first), false)
  assert.equal(guard.isCurrent(second), true)
  guard.invalidate()
  assert.equal(guard.isCurrent(second), false)
  const third = guard.begin()
  assert.equal(guard.isCurrent(third), true)
})

test('command state bootstraps on reload and polls without a tab or workspace input', () => {
  assert.equal(shouldBootstrapCommandState(true), true)
  assert.equal(shouldBootstrapCommandState(false), false)
  assert.equal(commandPollDelay(null), null)
  assert.equal(commandPollDelay({ message: 'ready' }), null)
  assert.equal(commandPollDelay({ timer: { until: Date.now() + COMMAND_POLL_MS } }), COMMAND_POLL_MS)
})

test('reply drafts clear only after a successful delivery of the unchanged draft', () => {
  assert.equal(shouldClearReply(true), true)
  assert.equal(shouldClearReply(false), false)
  assert.equal(shouldClearReply(undefined), false)
  assert.equal(shouldClearReply(true, 'sent draft', 'sent draft'), true)
  assert.equal(shouldClearReply(true, 'edited draft', 'sent draft'), false)
  assert.equal(shouldClearReply(false, 'sent draft', 'sent draft'), false)
})

test('review target keys distinguish local reviews and GitLab merge requests', () => {
  assert.equal(reviewTargetKey({ id: 'review-1' }), 'review:review-1')
  assert.equal(reviewTargetKey({ id: 'review-1', mr: { repo: 'group/app', iid: 7 } }), 'mr:group/app!7')
  assert.notEqual(
    reviewTargetKey({ id: 'review-1', mr: { repo: 'group/app', iid: 7 } }),
    reviewTargetKey({ id: 'review-2', mr: { repo: 'group/app', iid: 8 } }),
  )
})

test('the Code Review page wires the tested state helpers into its effects and actions', () => {
  assert.match(pageSource, /createLatestGuard\(\)/)
  assert.match(pageSource, /shouldBootstrapCommandState\(alive\.current\)/)
  assert.match(pageSource, /commandPollDelay\(commandState\)/)
  assert.match(pageSource, /const loadCommands = useCallback/)
  assert.match(pageSource, /const copied = await copyPrompt\(\)/)
  assert.match(pageSource, /if \(copied\) \{ setPromptDialog\(null\); host\.navigate\('workflows'\) \}/)
  assert.match(pageSource, /action === 'cancel' && commandState\?\.timer/)
  assert.match(pageSource, /workspaceGate\.isCurrent\(token\)/)
  assert.match(pageSource, /mrGate\.isCurrent\(token\)/)
  assert.match(pageSource, /jobGate\.isCurrent\(jobToken\)/)
  assert.match(pageSource, /selectedWorkspaceRef\.current === workspace/)
  assert.match(pageSource, /if \(!workspaceId \|\| reviewJob \|\| reviewStartLock\.current\) return/)
  assert.match(pageSource, /reviewStartLock\.current = true/)
  assert.ok([...pageSource.matchAll(/selectedWorkspaceRef\.current === workspace/g)].length >= 3)
  assert.match(pageSource, /const fixPromptGate = useLatestGuard\(\)/)
  assert.match(pageSource, /const token = fixPromptGate\.begin\(\)/)
  assert.match(pageSource, /fixPromptGate\.isCurrent\(token\)/)
  assert.ok([...pageSource.matchAll(/fixPromptGate\.invalidate\(\)/g)].length >= 3)
  assert.match(pageSource, /localReviewTargetRef\.current/)
  assert.match(pageSource, /mrTargetRef\.current/)
  assert.doesNotMatch(pageSource, /currentReviewTargetRef/)
  assert.match(pageSource, /setStatusError\(crError\(statusResult\.reason\)\)/)
  assert.match(pageSource, /readOnly=\{sending\}/)
  assert.match(pageSource, /shouldClearReply\(delivered, replyRef\.current, draft\)/)
  assert.match(pageSource, /const commandGate = useLatestGuard\(\)/)
  assert.match(pageSource, /const tickCommands = useCallback/)
  assert.ok([...pageSource.matchAll(/commandGate\.begin\(\)/g)].length >= 3)
  assert.match(pageSource, /runCommand\('cancel', undefined, commandState\.timer\)/)
  assert.match(pageSource, /runCommand\('resume', undefined, commandState\.timer\)/)
})
