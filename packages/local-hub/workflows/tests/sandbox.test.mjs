import test from 'node:test'
import assert from 'node:assert/strict'
import { runWorkflowCode } from '../sandbox.mjs'

test('sandbox executes code with input/vars and returns JSON result with logs', async () => {
  const outcome = await runWorkflowCode({
    code: 'console.log("seen", input.value); return { doubled: input.value * 2, name: vars.name }',
    input: { value: 21 }, vars: { name: 'Ada' }, timeoutMs: 2000,
  })
  assert.deepEqual(outcome.result, { doubled: 42, name: 'Ada' })
  assert.equal(outcome.logs[0].text, 'seen 21')
})

test('sandbox exposes no process, require or filesystem globals', async () => {
  const outcome = await runWorkflowCode({
    code: 'return { process: typeof process, require: typeof require, fetch: typeof fetch }',
    input: null, vars: {}, timeoutMs: 2000,
  })
  assert.deepEqual(outcome.result, { process: 'undefined', require: 'undefined', fetch: 'undefined' })
})

test('sandbox terminates synchronous and asynchronous runaway code', async () => {
  await assert.rejects(runWorkflowCode({ code: 'while (true) {}', input: null, vars: {}, timeoutMs: 150 }), error => error.code === 'LH_CANCELLED')
  await assert.rejects(runWorkflowCode({ code: 'await new Promise(() => {})', input: null, vars: {}, timeoutMs: 150 }), error => error.code === 'LH_CANCELLED')
})
