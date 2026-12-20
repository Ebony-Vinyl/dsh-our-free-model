import test from 'node:test'
import assert from 'node:assert/strict'
import { runWorkflowCode } from '../sandbox.mjs'

test('sandbox executes code with input/vars and returns JSON result with logs', async () => {
  const outcome = await runWorkflowCode({
    code: 'console.log("seen", input.value); return { doubled: input.value * 2, name: vars.name }',
    input: { value: 21 }, vars: { name: 'Ada' }, timeoutMs: 5000,
  })
  assert.deepEqual(outcome.result, { doubled: 42, name: 'Ada' })
  assert.equal(outcome.logs[0].text, 'seen 21')
})

test('sandbox exposes no process, require or filesystem globals', async () => {
  const outcome = await runWorkflowCode({
    code: 'return { process: typeof process, require: typeof require, fetch: typeof fetch }',
    input: null, vars: {}, timeoutMs: 5000,
  })
  assert.deepEqual(outcome.result, { process: 'undefined', require: 'undefined', fetch: 'undefined' })
})

test('sandbox preserves the message of a user-authored thrown error', async () => {
  await assert.rejects(runWorkflowCode({
    code: 'throw new Error("boom from workflow")', input: null, vars: {}, timeoutMs: 5000,
  }), error => error.code === 'LH_OPERATION_FAILED' && error.reason === 'WORKFLOW_CODE_FAILED'
    && error.detail === 'boom from workflow')
})

test('sandbox cannot climb an injected value prototype into the host realm', async () => {
  for (const code of [
    'return vars.constructor.constructor("return typeof process")()',
    'return input.constructor.constructor("return typeof process")()',
    'return console.log.constructor("return typeof process")()',
  ]) {
    await assert.rejects(runWorkflowCode({ code, input: {}, vars: {}, timeoutMs: 5000 }),
      error => error.code === 'LH_OPERATION_FAILED' && error.reason === 'WORKFLOW_CODE_FAILED')
  }
})

test('sandbox keeps context-native built-ins and normal async code working', async () => {
  const outcome = await runWorkflowCode({
    code: 'const value = await Promise.resolve(Math.max(2, 3)); return { value, map: new Map([["a", 1]]).get("a") }',
    input: null, vars: {}, timeoutMs: 5000,
  })
  assert.deepEqual(outcome.result, { value: 3, map: 1 })
})

test('sandbox rebuilds logs and ignores Array.prototype.toJSON tampering', async () => {
  const outcome = await runWorkflowCode({
    code: `Array.prototype.toJSON = () => Array.from({ length: 100 }, () => ({ level: 'error', text: 'x'.repeat(100000), extra: true }));
      console.log('first', { hidden: 'x'.repeat(20000) });
      return { ok: true }`,
    input: null, vars: {}, timeoutMs: 5000,
  })
  assert.deepEqual(outcome.result, { ok: true })
  assert.equal(outcome.logs.length, 1)
  assert.deepEqual(Object.keys(outcome.logs[0]).sort(), ['level', 'text'])
  assert.equal(outcome.logs[0].level, 'log')
  assert.equal(outcome.logs[0].text.startsWith('first '), true)
  assert.ok(outcome.logs[0].text.length <= 2000)
})

test('sandbox bounds malicious serialization hooks', async () => {
  await assert.rejects(runWorkflowCode({
    code: 'return { toJSON() { while (true) {} } }', input: null, vars: {}, timeoutMs: 250,
  }), error => error.code === 'LH_CANCELLED' && error.reason === 'CODE_TIMEOUT')
  await assert.rejects(runWorkflowCode({
    code: "return { toJSON() { return 'x'.repeat(300000) } }", input: null, vars: {}, timeoutMs: 5000,
  }), error => error.code === 'LH_OPERATION_FAILED' && error.reason === 'WORKFLOW_CODE_FAILED')
})

test('sandbox terminates synchronous and asynchronous runaway code', async () => {
  await assert.rejects(runWorkflowCode({ code: 'while (true) {}', input: null, vars: {}, timeoutMs: 150 }), error => error.code === 'LH_CANCELLED')
  await assert.rejects(runWorkflowCode({ code: 'await new Promise(() => {})', input: null, vars: {}, timeoutMs: 150 }), error => error.code === 'LH_CANCELLED')
})
