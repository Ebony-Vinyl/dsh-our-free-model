import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { DICT } from '../packages/standalone/frontend/i18n.mjs'
import { removeForcedJson, usesForcedJson } from '../packages/standalone/frontend/workflows/config-state.mjs'
import { workflowError } from '../packages/standalone/frontend/workflows/errors.mjs'
import { createRequestEpoch, createWorkflowDraftStore, createWorkflowLoader, flushBeforeChange } from '../packages/standalone/frontend/workflows/persistence.mjs'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('switching waits for dirty or in-flight work and rejects failed saves', async () => {
  let saves = 0
  const clean = await flushBeforeChange({ dirty: false, saving: false, save: async () => { saves++; return true } })
  assert.equal(clean, true)
  assert.equal(saves, 0)

  const pending = deferred()
  let called = 0
  const switching = flushBeforeChange({ dirty: false, saving: true, save: () => { called++; return pending.promise } })
  let settled = false
  void switching.then(() => { settled = true })
  await Promise.resolve()
  assert.equal(called, 1)
  assert.equal(settled, false)
  pending.resolve(false)
  assert.equal(await switching, false)

  const failure = await flushBeforeChange({ dirty: true, saving: false, save: async () => false })
  assert.equal(failure, false)
})

test('request epochs abort stale loads and only expose the newest request', () => {
  const epoch = createRequestEpoch()
  const first = epoch.begin()
  const second = epoch.begin()
  assert.equal(first.signal.aborted, true)
  assert.equal(first.isCurrent(), false)
  assert.equal(second.signal.aborted, false)
  assert.equal(second.isCurrent(), true)
  epoch.invalidate()
  assert.equal(second.signal.aborted, true)
  assert.equal(second.isCurrent(), false)
})

test('workflow loader refuses a failed flush before fetching', async () => {
  const loader = createWorkflowLoader()
  let started = 0
  let fetched = 0
  let committed = 0
  const loaded = await loader.load({
    flush: async () => false,
    start: () => { started++ },
    fetch: async () => { fetched++; return { workflow: { id: 'unexpected' } } },
    commit: () => { committed++ },
    fail: () => assert.fail('must not fail without fetching'),
  })
  assert.equal(loaded, false)
  assert.equal(started, 0)
  assert.equal(fetched, 0)
  assert.equal(committed, 0)
})

test('workflow loader flushes edits made while GET is in flight before committing', async () => {
  const loader = createWorkflowLoader()
  const response = deferred()
  let dirty = false
  let flushes = 0
  let committed
  let started = 0
  let finished = 0
  const loading = loader.load({
    flush: async () => {
      flushes++
      if (!dirty) return true
      dirty = false
      return true
    },
    start: () => { started++ },
    fetch: () => response.promise,
    commit: value => { committed = value },
    fail: reason => assert.fail(`unexpected failure: ${reason}`),
    finish: () => { finished++ },
  })
  await Promise.resolve()
  assert.equal(started, 1)
  dirty = true
  response.resolve({ workflow: { id: 'saved-first' } })
  assert.equal(await loading, true)
  assert.equal(flushes, 2)
  assert.deepEqual(committed, { workflow: { id: 'saved-first' } })
  assert.equal(finished, 1)
})

test('workflow loader stops a switch when a late edit cannot be saved', async () => {
  const loader = createWorkflowLoader()
  const response = deferred()
  let dirty = false
  let flushes = 0
  let committed = 0
  let failed = 0
  let finished = 0
  const loading = loader.load({
    flush: async () => {
      flushes++
      return !dirty
    },
    fetch: () => response.promise,
    commit: () => { committed++ },
    fail: () => { failed++ },
    finish: () => { finished++ },
  })
  await Promise.resolve()
  dirty = true
  response.resolve({ workflow: { id: 'must-not-open' } })
  assert.equal(await loading, false)
  assert.equal(flushes, 2)
  assert.equal(committed, 0)
  assert.equal(failed, 0)
  assert.equal(finished, 1)
})

test('a newer workflow load wins and stale success or failure cannot update the editor', async () => {
  const loader = createWorkflowLoader()
  const first = deferred()
  const second = deferred()
  const signals = []
  const committed = []
  const failures = []
  const firstLoad = loader.load({
    flush: async () => true,
    fetch: signal => { signals.push(signal); return first.promise },
    commit: value => committed.push(value),
    fail: reason => failures.push(reason),
  })
  await Promise.resolve()
  const secondLoad = loader.load({
    flush: async () => true,
    fetch: signal => { signals.push(signal); return second.promise },
    commit: value => committed.push(value),
    fail: reason => failures.push(reason),
  })
  await Promise.resolve()
  assert.equal(signals[0].aborted, true)
  assert.equal(signals[1].aborted, false)
  second.resolve({ workflow: { id: 'second' } })
  first.reject(new Error('aborted'))
  assert.equal(await secondLoad, true)
  assert.equal(await firstLoad, false)
  assert.deepEqual(committed, [{ workflow: { id: 'second' } }])
  assert.deepEqual(failures, [])
})

test('a newer switch cancels an older one even while the older save is still pending', async () => {
  const loader = createWorkflowLoader()
  const firstSave = deferred()
  let firstFetches = 0
  const commits = []
  const firstLoad = loader.load({
    flush: () => firstSave.promise,
    fetch: async () => { firstFetches++; return { workflow: { id: 'stale' } } },
    commit: value => commits.push(value),
    fail: reason => assert.fail(`unexpected first failure: ${reason}`),
  })
  await Promise.resolve()
  const secondLoad = loader.load({
    flush: async () => true,
    fetch: async () => ({ workflow: { id: 'newest' } }),
    commit: value => commits.push(value),
  })
  firstSave.resolve(true)
  assert.equal(await secondLoad, true)
  assert.equal(await firstLoad, false)
  assert.equal(firstFetches, 0)
  assert.deepEqual(commits, [{ workflow: { id: 'newest' } }])
})

test('a newer load takes over the pending state and finishes the older lifecycle once', async () => {
  const loader = createWorkflowLoader()
  const first = deferred()
  let pending = ''
  const counts = { starts: 0, finishes: 0, commits: 0 }
  const firstLoad = loader.load({
    flush: async () => true,
    start: () => { counts.starts++; pending = 'load' },
    fetch: () => first.promise,
    commit: () => { counts.commits++ },
    finish: () => { counts.finishes++; pending = '' },
  })
  await Promise.resolve()
  assert.equal(pending, 'load')
  const secondLoad = loader.load({
    flush: async () => true,
    start: () => { counts.starts++; pending = 'load' },
    fetch: async () => ({ workflow: { id: 'newest' } }),
    commit: () => { counts.commits++ },
    finish: () => { counts.finishes++; pending = '' },
  })
  assert.equal(await secondLoad, true)
  assert.equal(pending, '')
  assert.equal(counts.starts, 2)
  assert.equal(counts.finishes, 2)
  assert.equal(counts.commits, 1)
  first.reject(new Error('aborted'))
  assert.equal(await firstLoad, false)
  assert.equal(counts.finishes, 2)
  assert.equal(pending, '')
})

test('a second load that fails its pre-flush clears the previous pending state', async () => {
  const loader = createWorkflowLoader()
  const first = deferred()
  let pending = ''
  const counts = { starts: 0, finishes: 0, failures: 0 }
  const firstLoad = loader.load({
    flush: async () => true,
    start: () => { counts.starts++; pending = 'load' },
    fetch: () => first.promise,
    commit: () => assert.fail('stale load must not commit'),
    fail: () => { counts.failures++ },
    finish: () => { counts.finishes++; pending = '' },
  })
  await Promise.resolve()
  assert.equal(pending, 'load')
  const secondLoad = loader.load({
    flush: async () => false,
    start: () => { counts.starts++; pending = 'load' },
    fetch: async () => assert.fail('must not fetch after a failed pre-flush'),
    commit: () => assert.fail('must not commit after a failed pre-flush'),
    fail: () => { counts.failures++ },
    finish: () => { counts.finishes++; pending = '' },
  })
  assert.equal(await secondLoad, false)
  assert.equal(pending, '')
  assert.equal(counts.starts, 1)
  assert.equal(counts.finishes, 1)
  assert.equal(counts.failures, 0)
  first.reject(new Error('aborted'))
  assert.equal(await firstLoad, false)
  assert.equal(pending, '')
  assert.equal(counts.finishes, 1)
})

test('a second load whose pre-flush rejects also clears the previous pending state', async () => {
  const loader = createWorkflowLoader()
  const first = deferred()
  let pending = ''
  const counts = { starts: 0, finishes: 0, failures: 0 }
  const firstLoad = loader.load({
    flush: async () => true,
    start: () => { counts.starts++; pending = 'load' },
    fetch: () => first.promise,
    commit: () => assert.fail('stale load must not commit'),
    fail: () => { counts.failures++ },
    finish: () => { counts.finishes++; pending = '' },
  })
  await Promise.resolve()
  const secondLoad = loader.load({
    flush: async () => { throw new Error('flush failed') },
    start: () => { counts.starts++; pending = 'load' },
    fetch: async () => assert.fail('must not fetch after a rejected pre-flush'),
    commit: () => assert.fail('must not commit after a rejected pre-flush'),
    fail: () => { counts.failures++ },
    finish: () => { counts.finishes++; pending = '' },
  })
  assert.equal(await secondLoad, false)
  assert.equal(pending, '')
  assert.equal(counts.starts, 1)
  assert.equal(counts.finishes, 1)
  assert.equal(counts.failures, 1)
  first.reject(new Error('aborted'))
  assert.equal(await firstLoad, false)
  assert.equal(pending, '')
  assert.equal(counts.finishes, 1)
})

test('a failed save keeps its draft and error for the next workflow load', async () => {
  const drafts = createWorkflowDraftStore()
  const pending = deferred()
  const initial = { workflow: { id: 'wf-1', revision: 2, graph: { nodes: [] } }, viewport: { x: 1, y: 2, zoom: 1 } }
  drafts.beginSave('wf-1', initial, pending.promise)
  assert.equal(drafts.peek('wf-1').pending, pending.promise)
  assert.equal(drafts.peek('wf-1').draft, initial)
  let settled = false
  const waiting = drafts.wait('wf-1').then(value => { settled = true; return value })
  await Promise.resolve()
  assert.equal(settled, false)
  const latest = { workflow: { id: 'wf-1', revision: 2, graph: { nodes: [{ id: 'n1' }] } }, viewport: { x: 5, y: 6, zoom: 1.2 } }
  drafts.finishSave('wf-1', { ok: false, draft: latest, error: '保存失败，已保留当前修改' })
  pending.resolve(false)
  const entry = await waiting
  assert.equal(entry.error, '保存失败，已保留当前修改')
  assert.deepEqual(entry.draft, latest)
  assert.equal(entry.pending, null)

  const retry = deferred()
  drafts.beginSave('wf-1', latest, retry.promise)
  assert.equal(drafts.peek('wf-1').error, '')
  assert.equal(drafts.peek('wf-1').pending, retry.promise)
  drafts.finishSave('wf-1', { ok: true, draft: null })
  retry.resolve(true)
  assert.equal(await drafts.wait('wf-1'), null)
  assert.equal(drafts.peek('wf-1'), null)
})

test('a successful save clears the draft while a save with newer edits keeps the latest draft', async () => {
  const drafts = createWorkflowDraftStore()
  const pending = deferred()
  const initial = { workflow: { id: 'wf-2', revision: 1 }, viewport: { x: 0, y: 0, zoom: 1 } }
  drafts.beginSave('wf-2', initial, pending.promise)
  assert.equal(drafts.peek('wf-2').draft, initial)
  const latest = { workflow: { id: 'wf-2', revision: 2 }, viewport: { x: 2, y: 3, zoom: 0.9 } }
  drafts.remember('wf-2', latest)
  assert.equal(drafts.peek('wf-2').draft, latest)
  drafts.finishSave('wf-2', { ok: true, draft: latest })
  pending.resolve(true)
  const entry = await drafts.wait('wf-2')
  assert.equal(entry.draft, latest)
  assert.equal(entry.error, '')
  assert.equal(entry.pending, null)

  drafts.finishSave('wf-2', { ok: true, draft: null })
  assert.equal(await drafts.wait('wf-2'), null)
  assert.equal(drafts.peek('wf-2'), null)
})

test('workflow errors and the local.saved dictionary entry are bilingual', () => {
  assert.equal(workflowError({ details: { reason: 'REVISION_CONFLICT' } }, 'zh'), '工作流已被其他页面修改；可覆盖远端版本，或先复制本地修改再刷新。')
  assert.equal(workflowError({ details: { reason: 'REVISION_CONFLICT' } }, 'en'), 'This workflow was changed in another page. Overwrite the remote version, or copy your local changes before refreshing.')
  assert.equal(workflowError({ code: 'LH_BUSY' }, 'en'), 'The operation is busy or the workflow has a revision conflict. Try again shortly.')
  assert.equal(workflowError({ message: 'upstream detail' }, 'en'), 'upstream detail')
  assert.equal(workflowError({}, 'en'), 'Workflow operation failed. Please retry.')
  assert.ok(DICT.zh['local.saved'])
  assert.ok(DICT.en['local.saved'])
  assert.notEqual(DICT.zh['local.saved'], DICT.en['local.saved'])
})

test('workflow errors map approval, run input, and node config reasons without leaking internals', () => {
  const cases = [
    ['APPROVAL_NOTE_REQUIRED', '请填写审批备注后再批准或拒绝。', 'Enter an approval note before approving or rejecting.'],
    ['RUN_INPUT_REQUIRED', '请填写必填的运行输入。', 'Fill in the required run inputs.'],
    ['RUN_INPUT_TYPE', '运行输入的类型不正确。', 'A run input has an invalid type.'],
    ['RUN_INPUT_INVALID', '运行输入无效，请检查后重试。', 'The run input is invalid. Check it and try again.'],
    ['ACTIVE_RUN_LIMIT', '当前运行中的工作流过多，请稍后重试。', 'Too many workflows are running. Try again shortly.'],
    ['AGENT_MCP_ROLLBACK_FAILED', '回滚 Agent MCP 配置失败，请检查客户端配置。', 'Could not roll back the Agent MCP configuration. Check the client setup.'],
  ]
  for (const [reason, zh, en] of cases) {
    const error = { code: 'LH_INVALID_INPUT', message: 'internal detail', details: { reason } }
    assert.equal(workflowError(error, 'zh'), zh)
    assert.equal(workflowError(error, 'en'), en)
  }
  const config = (reason, locale) => workflowError({ code: 'LH_INVALID_INPUT', message: 'WORKFLOW_CONFIG:internal', details: { reason } }, locale)
  assert.equal(config('WORKFLOW_CONFIG:output.value', 'zh'), '输出节点的输出内容无效或过大。')
  assert.equal(config('WORKFLOW_CONFIG:llm.json_unsupported', 'en'), 'Model nodes do not support forced JSON output. Remove the JSON setting.')
  assert.equal(config('WORKFLOW_CONFIG:approval.noteRequired', 'zh'), '审批节点的“必须填写备注”设置无效。')
  assert.equal(config('WORKFLOW_CONFIG:trigger.input_required', 'en'), "A start input's required setting is invalid.")
  assert.equal(config('WORKFLOW_CONFIG:some.future_rule', 'en'), 'A workflow node configuration is invalid. Check the node settings.')
  assert.equal(workflowError({ code: 'LH_INVALID_INPUT', message: 'secret internal detail' }, 'en'), 'The input is invalid. Check it and try again.')
  assert.equal(workflowError({ code: 'LH_INVALID_INPUT' }, 'zh'), '输入内容无效，请检查后重试。')
  assert.doesNotMatch(workflowError({ code: 'LH_INVALID_INPUT', message: 'secret internal detail' }, 'en'), /secret|LH_INVALID_INPUT/)
  assert.equal(workflowError({ message: 'upstream detail' }, 'en'), 'upstream detail')
  assert.equal(workflowError({ details: { reason: 'constructor' } }, 'en'), 'Workflow operation failed. Please retry.')
  assert.equal(workflowError({ code: 'constructor' }, 'en'), 'Workflow operation failed. Please retry.')
})

test('the workflow editor wires unload flushing and the owned loader', () => {
  const source = fs.readFileSync(new URL('../packages/standalone/frontend/workflows/index.tsx', import.meta.url), 'utf8')
  assert.match(source, /workflowLoader\.load\(/)
  assert.match(source, /window\.addEventListener\('pagehide', flush\)/)
  assert.match(source, /window\.addEventListener\('beforeunload', onBeforeUnload\)/)
  assert.match(source, /if \(!\(await flushBeforeSwitch\(\)\)\) return/)
  assert.match(source, /if \(!workflowRef\.current \|\| !dirtyRef\.current\) return true/)
})

test('the workflow editor waits for pending saves and restores unsaved drafts', () => {
  const source = fs.readFileSync(new URL('../packages/standalone/frontend/workflows/index.tsx', import.meta.url), 'utf8')
  assert.match(source, /import \{ createWorkflowLoader, flushBeforeChange, workflowDrafts \} from '\.\/persistence\.mjs'/)
  assert.match(source, /workflowDrafts\.beginSave\(target\.id, snapshotDraft\(\), loop\)/)
  assert.match(source, /workflowDrafts\.remember\(current\.id, snapshotDraft\(\)\)/)
  assert.match(source, /workflowDrafts\.finishSave\(target\.id, \{ ok, draft: unsaved, error: saveErrorRef\.current \}\)/)
  assert.match(source, /await workflowDrafts\.wait\(id\)/)
  assert.match(source, /const queuedDraft = workflowDrafts\.peek\(id\)/)
  assert.match(source, /dirtyRef\.current = Boolean\(draft\); setDirty\(Boolean\(draft\)\)/)
  assert.match(source, /setSaveError\(restoredError\); saveErrorRef\.current = restoredError/)
  assert.match(source, /if \(type === 'run\.waiting'\) \{/)
  assert.match(source, /noteRequired: true/)
})

test('approval noteRequired is typed and enforced in the run dock', () => {
  const types = fs.readFileSync(new URL('../packages/standalone/frontend/workflows/types.ts', import.meta.url), 'utf8')
  assert.match(types, /approval\?: \{[^}]*noteRequired\?: boolean/)
  assert.match(types, /\{ type: 'run\.waiting';[^}]*noteRequired\?: boolean/)

  const dock = fs.readFileSync(new URL('../packages/standalone/frontend/workflows/run-dock.tsx', import.meta.url), 'utf8')
  assert.ok(dock.includes('approvalNode?.approval?.noteRequired === true'))
  assert.ok(dock.includes('if (approvalNoteRequired && !note.trim())'))
  assert.ok(dock.includes("setApprovalError(L('请填写审批备注。', 'Enter an approval note.'))"))
  assert.ok(dock.includes("placeholder={approvalNoteRequired ? L('备注（必填）', 'Note (required)') : L('备注（可选）', 'Note (optional)')}"))
  assert.ok(dock.includes('required={approvalNoteRequired}'))
  assert.ok(dock.includes('aria-required={approvalNoteRequired}'))
  assert.ok(dock.includes('aria-invalid={approvalError ? true : undefined}'))
  assert.ok(dock.includes('onClick={() => submitApproval(false)}'))
  assert.ok(dock.includes('onClick={() => submitApproval(true)}'))
  assert.doesNotMatch(dock, /onClick=\{\(\) => onApprove\(/)
  assert.ok(dock.includes("useEffect(() => { setNote(''); setApprovalError('') }, [run?.id, approvalNode?.nodeId])"))
})

test('LLM JSON mode is unsupported in every editor path', () => {
  const original = { model: 'model-a', prompt: '{{ input }}', json: true }
  assert.equal(usesForcedJson(original), true)
  assert.deepEqual(removeForcedJson(original), { model: 'model-a', prompt: '{{ input }}' })
  assert.equal('json' in original, true)
  assert.equal(usesForcedJson({ json: false }), false)

  const inspector = fs.readFileSync(new URL('../packages/standalone/frontend/workflows/inspector.tsx', import.meta.url), 'utf8')
  const catalog = fs.readFileSync(new URL('../packages/standalone/frontend/workflows/catalog.ts', import.meta.url), 'utf8')
  const templates = fs.readFileSync(new URL('../packages/local-hub/workflows/templates.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(inspector, /setConfig\(\{ json \}\)/)
  assert.doesNotMatch(inspector, /Toggle checked=\{config\.json/)
  assert.match(inspector, /usesForcedJson\(config\)/)
  assert.match(inspector, /removeForcedJson\(config\)/)
  assert.match(inspector, /step\.type === 'llm' && usesForcedJson\(value\)/)
  assert.doesNotMatch(catalog, /case 'llm': return \{[^}]*\bjson\s*:/)
  assert.doesNotMatch(catalog, /type: 'llm', config: \{[^}]*\bjson\s*:/)
  assert.doesNotMatch(templates, /\bjson\s*:\s*true\b/)
})
