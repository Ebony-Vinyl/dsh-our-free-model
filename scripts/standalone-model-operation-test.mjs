import assert from 'node:assert/strict'
import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { t } from '../packages/standalone/frontend/i18n.mjs'
import { probeNotice, testModelIdFor } from '../packages/standalone/frontend/models-data.mjs'
import vm from 'node:vm'

// 执行组件实际的异步操作函数，模拟 Host 返回和状态更新，不复制业务逻辑。
const source = fs.readFileSync(new URL('../packages/standalone/frontend/models.tsx', import.meta.url), 'utf8')
const start = source.indexOf('  const run = async')
const end = source.indexOf('  const cancel =', start)
assert.ok(start >= 0 && end > start, '模型操作函数必须可定位')
const operationSource = stripTypeScriptTypes(source.slice(start, end))
const model = { id: 'fixture/model', name: '测试模型' }
const result = { ok: true, text: '成功回答', latencyMs: 10 }
function operation(host, options = {}) {
  const state = { test: undefined, operation: undefined, error: '', message: '' }
  const pending = { current: undefined }
  const activeRef = { current: true }
  const context = {
    host, pending, activeRef, AbortController, Error, t, testModelIdFor, probeNotice,
    summary: options.summary ?? { eacAuth: { authorized: true, starred: true } },
    isNvidiaNim: options.isNvidiaNim ?? (() => false),
    needsNvidiaNimAuth: options.needsNvidiaNimAuth ?? (() => false),
    setTest: value => { state.test = typeof value === 'function' ? value(state.test) : value },
    setOperation: value => { state.operation = value },
    setError: value => { state.error = value },
    setMessage: value => { state.message = value },
  }
  const run = vm.runInNewContext(operationSource + '\nrun', context)
  return { run, state, pending, activeRef }
}

export async function verifyModelOperation() {
  let lockedCalls = 0
  const locked = operation({
    testModel: async () => { lockedCalls += 1; return result },
    refresh: async () => {},
  }, { isNvidiaNim: () => true, needsNvidiaNimAuth: () => true })
  await locked.run('test', model)
  assert.equal(lockedCalls, 0, '未完成 GitHub 授权与 Star 时不得调用模型测试')
  assert.equal(locked.state.test, undefined)

  const refreshFailed = operation({
    testModel: async () => result,
    refresh: async () => { throw new Error('摘要暂时不可用') },
  })
  await refreshFailed.run('test', model)
  assert.equal(refreshFailed.state.test.state, 'success', '摘要刷新失败不能覆盖已成功的测试')
  assert.equal(refreshFailed.state.test.result, result, '成功回答必须保留')
  assert.match(refreshFailed.state.error, /摘要暂时不可用/, '摘要错误应单独提示')
  assert.equal(refreshFailed.state.operation, undefined)
  assert.equal(refreshFailed.pending.current, undefined)

  let refreshed = false
  const testFailed = operation({
    testModel: async () => { throw new Error('推理失败') },
    refresh: async () => { refreshed = true },
  })
  await testFailed.run('test', model)
  assert.equal(testFailed.state.test.state, 'error')
  assert.equal(testFailed.state.test.error, '推理失败')
  assert.equal(refreshed, false)
  assert.equal(testFailed.state.operation, undefined)

  const modelIds = []
  const succeeded = operation({ testModel: async id => { modelIds.push(id); return result }, refresh: async () => {} })
  await succeeded.run('test', model)
  await succeeded.run('test', { ...model, testModelId: 'account:' + model.id })
  assert.deepEqual(modelIds, [model.id, 'account:' + model.id])
  assert.equal(succeeded.state.test.state, 'success')
  assert.equal(succeeded.state.error, '')

  // #1249: a probe names the one model it probed and its verdict; a skipped
  // (breaker-open) probe says so instead of claiming completion.
  const probed = operation({ refreshModels: async () => ({ results: { 'big-pickle': { state: 'available', latencyMs: 2188 } } }) })
  await probed.run('probe')
  assert.match(probed.state.message, /big-pickle/, 'probe notice must name the probed model')
  assert.doesNotMatch(probed.state.message, /探测已完成|probe finished/, 'no more blanket completion claim')
  const skipped = operation({ refreshModels: async () => ({ skipped: 'quota', retryAt: Date.now() + 60_000 }) })
  await skipped.run('probe')
  assert.match(skipped.state.message, /限流|throttled/i, 'breaker-skipped probe must say it was skipped')
  const none = operation({ refreshModels: async () => undefined })
  await none.run('probe')
  assert.match(none.state.message, /没有可探测|No model to probe/, 'empty outcome must not claim completion')

  const probeFailed = operation({ refreshModels: async () => { throw new Error('探测失败') } })
  await probeFailed.run('probe')
  assert.equal(probeFailed.state.error, '探测失败')
  assert.equal(probeFailed.state.test, undefined)
  assert.equal(probeFailed.state.operation, undefined)

  let rejectRefresh
  let notifyRefresh
  const refreshStarted = new Promise(resolve => { notifyRefresh = resolve })
  const cancelled = operation({
    testModel: async () => result,
    refresh: () => new Promise((_resolve, reject) => { rejectRefresh = reject; notifyRefresh() }),
  })
  const running = cancelled.run('test', model)
  await refreshStarted
  assert.equal(cancelled.state.test.state, 'success')
  cancelled.activeRef.current = false
  cancelled.pending.current.abort()
  cancelled.pending.current = undefined
  rejectRefresh(new Error('离开页面后的迟到错误'))
  await running
  assert.equal(cancelled.state.error, '', '离开页面后的错误不得更新状态')
}
